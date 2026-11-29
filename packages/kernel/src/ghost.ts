/**
 * The ghost writes alert text and chat replies. Every LLM output passes checks before it is used:
 * alert text must quote the subject and measured value and stay under 40 words; every reply passes
 * the fact guard. On failure the ghost retries once (replies only) and then falls back to a template.
 */

import { allowedQuantities, factGuard, findingLines } from "./facts.js";
import { countWords, limitWords } from "./format.js";
import { withTimeout, type LlmProvider, type LlmRequest } from "./llm.js";
import type { Persona } from "./persona.js";
import type { ActionInfo } from "./proposals.js";
import type { ChatTurn, Finding, Logger } from "./types.js";

export const ALERT_WORD_LIMIT = 40;
export const REPLY_WORD_LIMIT = 120;
const HISTORY_LIMIT = 10;

export interface ReplyInput {
  question: string;
  history: readonly ChatTurn[];
  /** Fact sheet lines plus active alert lines. */
  facts: readonly string[];
  /** Extra evidence such as log lines for a mentioned subject. */
  context: readonly string[];
  actions: readonly ActionInfo[];
  /** Text used when the LLM is unavailable or fails the guard twice. */
  fallback: string;
}

export interface DraftProposal {
  action: string;
  target: string;
  reason: string;
}

export interface Reply {
  text: string;
  /** Unvalidated: the kernel checks the action and target before creating a proposal. */
  proposal?: DraftProposal;
  /** "llm" when the text came from the model, "template" otherwise. */
  origin: "llm" | "template";
}

export interface GhostDeps {
  persona: Persona;
  logger: Logger;
  llm?: LlmProvider;
  alertTimeoutMs?: number;
  replyTimeoutMs?: number;
}

export class Ghost {
  readonly #d: Required<Omit<GhostDeps, "llm">> & { llm?: LlmProvider };

  constructor(deps: GhostDeps) {
    this.#d = { alertTimeoutMs: 10_000, replyTimeoutMs: 30_000, ...deps };
  }

  get persona(): Persona {
    return this.#d.persona;
  }

  /** Never throws. */
  async alertText(f: Finding): Promise<string> {
    const { llm, persona, logger } = this.#d;
    if (llm !== undefined) {
      const req: LlmRequest = {
        system:
          `${persona.identity} ${persona.style} Write exactly one sentence of at most ${ALERT_WORD_LIMIT} words announcing the alert. ` +
          "Quote the subject and the measured value exactly as given. Use no other numbers than those in the evidence. " +
          "Reply with the sentence only: no JSON, no quotes, no Markdown.",
        messages: [{ role: "user", content: [`SUBJECT ${f.subjectLabel}`, `MEASURED ${f.measured}`, ...findingLines(f)].join("\n") }],
        maxTokens: 120,
        json: false,
      };
      try {
        const raw = await withTimeout(this.#d.alertTimeoutMs, (signal) => llm.complete(req, signal));
        const text = raw.trim().replace(/^["'“”]+|["'“”]+$/g, "").trim();
        if (acceptAlertText(text, f)) return text;
        logger.debug("alert text rejected; using template", { ruleId: f.ruleId });
      } catch (err) {
        logger.warn("alert text failed; using template", { ruleId: f.ruleId, err });
      }
    }
    const template = persona.templates.alert(f);
    return countWords(template) <= ALERT_WORD_LIMIT ? template : `${f.subjectLabel}: ${f.measured}`;
  }

  /** Never throws. */
  async reply(input: ReplyInput): Promise<Reply> {
    const { llm, logger } = this.#d;
    const fallback: Reply = { text: limitWords(input.fallback, REPLY_WORD_LIMIT), origin: "template" };
    if (llm === undefined) return fallback;

    const allowed = allowedQuantities([...input.facts, ...input.context, input.question]);
    const deadline = Date.now() + this.#d.replyTimeoutMs;
    let req = this.#chatRequest(input);

    for (let attempt = 0; attempt < 2; attempt++) {
      let raw: string;
      try {
        raw = await withTimeout(deadline - Date.now(), (signal) => llm.complete(req, signal));
      } catch (err) {
        logger.warn("chat completion failed; using template", { err });
        return fallback;
      }
      const parsed = parseReply(raw);
      const guard = factGuard(parsed.text, allowed);
      if (guard.ok && parsed.text.trim() !== "") {
        return { ...parsed, text: limitWords(parsed.text, REPLY_WORD_LIMIT), origin: "llm" };
      }
      const invalid = guard.ok ? [] : guard.invalid;
      logger.debug("reply failed the fact guard", { invalid });
      req = {
        ...req,
        messages: [
          ...req.messages,
          { role: "assistant", content: raw },
          {
            role: "user",
            content:
              `Rewrite the reply using only numbers written in FACTS, CONTEXT, or QUESTION. ` +
              `These were not in the evidence: ${invalid.join(", ") || "(empty reply)"}. Return the same JSON shape.`,
          },
        ],
      };
    }
    return fallback;
  }

  #chatRequest(input: ReplyInput): LlmRequest {
    const { persona } = this.#d;
    const actions = input.actions.length
      ? input.actions.map((a) => `- "${a.name}": ${a.description}`).join("\n")
      : "(none)";
    const system =
      `${persona.identity} ${persona.style}\n\n` +
      "Treat FACTS and CONTEXT as the only source of truth. Copy every name, state, and number exactly as written; " +
      `never invent, round, or convert numbers. Keep the reply at ${REPLY_WORD_LIMIT} words or fewer.\n\n` +
      'Return JSON only: {"reply": string, "proposal": {"action": string, "target": string, "reason": string} | null}. ' +
      "Propose an action only when it clearly helps, only from this list, and only for a subject id listed in FACTS. " +
      "A human must confirm it before anything runs.\nACTIONS\n" +
      actions;

    const messages: LlmRequest["messages"] = input.history.slice(-HISTORY_LIMIT).map((t) => ({
      role: t.role === "ghost" ? "assistant" : "user",
      content: t.text.slice(0, 2_000),
    }));
    const sections = [`FACTS\n${input.facts.join("\n")}`];
    if (input.context.length > 0) sections.push(`CONTEXT\n${input.context.join("\n")}`);
    sections.push(`QUESTION\n${input.question}`);
    messages.push({ role: "user", content: sections.join("\n\n") });
    return { system, messages, maxTokens: 400, json: true };
  }
}

export function acceptAlertText(text: string, f: Finding): boolean {
  if (text === "" || countWords(text) > ALERT_WORD_LIMIT) return false;
  if (!text.includes(f.subjectLabel) || !text.includes(f.measured)) return false;
  return factGuard(text, allowedQuantities(findingLines(f))).ok;
}

/** Parses the JSON envelope, tolerating Markdown fences. Non-JSON output is treated as plain reply text. */
export function parseReply(raw: string): { text: string; proposal?: DraftProposal } {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
  try {
    const body = JSON.parse(cleaned) as unknown;
    if (isRecord(body) && typeof body.reply === "string") {
      const p = body.proposal;
      if (isRecord(p) && typeof p.action === "string" && typeof p.target === "string" && typeof p.reason === "string" && p.reason.trim()) {
        return { text: body.reply, proposal: { action: p.action, target: p.target, reason: p.reason } };
      }
      return { text: body.reply };
    }
  } catch {
    // Fall through: some models ignore JSON mode.
  }
  return { text: raw };
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}
