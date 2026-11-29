/**
 * The kernel wires the pieces together:
 *
 *   Source --frames--> pure rules --findings--> alerts + ghost text --> listeners (UI, CLI, ...)
 *                                     \--> proposal policy --> ProposalStore --(confirm only)--> action
 *
 * Adapters supply the source, rules, metric formatting, actions, and persona. UIs subscribe with
 * `on`, and call `ask`, `confirm`, `cancel`, and `speak`.
 */

import { randomUUID } from "node:crypto";
import { alertLines, factLines, subjectLine } from "./facts.js";
import { Ghost } from "./ghost.js";
import type { LlmProvider, SpeechProvider } from "./llm.js";
import { withTimeout } from "./llm.js";
import { silentLogger } from "./logger.js";
import { MessageStore } from "./messages.js";
import { defaultPersona, type Persona } from "./persona.js";
import { ProposalStore, type ActionInfo, type ActionRegistry } from "./proposals.js";
import { evaluate, initialEngineState, labelOf, type EngineInput, type EngineState, type Rule } from "./rules.js";
import {
  systemClock,
  type Alert,
  type ChatTurn,
  type Clock,
  type Finding,
  type Frame,
  type GhostMessage,
  type GhostMessageKind,
  type Logger,
  type MetricSpecs,
  type Proposal,
  type RejectionReason,
  type Source,
  type Subject,
} from "./types.js";

export type KernelEvent =
  | { type: "frame"; frame: Frame; facts: string[] }
  | { type: "alert.raised"; alert: Alert; proposal?: Proposal }
  | { type: "alert.resolved"; alert: Alert }
  | { type: "proposal.updated"; proposal: Proposal }
  | { type: "message"; message: GhostMessage };

/** What an adapter proposes for a finding. `target` defaults to the finding's subject. */
export interface ProposalDraft {
  action: string;
  reason: string;
  target?: string;
}

export interface VerifyOptions {
  intervalMs: number;
  timeoutMs: number;
  /** Consecutive frames on which `expect` must hold. */
  settleChecks: number;
}

export interface KernelOptions {
  source: Source;
  // Rules carry their own memory type; the engine treats it as opaque.
  rules: readonly Rule<any>[];
  metrics?: MetricSpecs;
  actions?: ActionRegistry;
  /** Maps a raised finding to a proposed action, or null. */
  propose?: (finding: Finding, frame: Frame | undefined) => ProposalDraft | null;
  persona?: Persona;
  llm?: LlmProvider;
  speech?: SpeechProvider;
  pollIntervalMs?: number;
  /** Default: min(pollIntervalMs, 10 s). */
  readTimeoutMs?: number;
  proposalTtlMs?: number;
  verify?: Partial<VerifyOptions>;
  clock?: Clock;
  logger?: Logger;
  newId?: () => string;
}

export type ConfirmResult =
  | { ok: true; proposal: Proposal; message: GhostMessage }
  | { ok: false; reason: RejectionReason; proposal?: Proposal };

export interface KernelState {
  frame?: Frame;
  facts: string[];
  alerts: Alert[];
  proposals: Proposal[];
  messages: GhostMessage[];
  actions: ActionInfo[];
  rules: { id: string; description: string; severity: string }[];
}

const MAX_RESOLVED = 100;
const MAX_CONTEXT_LINES = 60;

export interface Kernel {
  start(): void;
  stop(): void;
  /** Reads the source once and evaluates the frame. Skipped if a read is already in flight. */
  tick(): Promise<void>;
  /** Evaluates a frame pushed by the adapter instead of polled. */
  ingest(frame: Frame): void;
  ask(question: string, history?: readonly ChatTurn[]): Promise<GhostMessage>;
  confirm(proposalId: string): Promise<ConfirmResult>;
  cancel(proposalId: string): { ok: true; proposal: Proposal } | { ok: false; reason: RejectionReason; proposal?: Proposal };
  /** Audio for a message the kernel wrote. Undefined when there is no speech provider or the id is unknown. */
  speak(messageId: string): Promise<{ audio: Uint8Array; mimeType: string } | undefined>;
  on(listener: (e: KernelEvent) => void): () => void;
  state(): KernelState;
  /** Resolves when queued alert work and recovery checks have finished. */
  idle(): Promise<void>;
  readonly hasLlm: boolean;
  readonly hasSpeech: boolean;
}

export function createKernel(opts: KernelOptions): Kernel {
  const ids = new Set<string>();
  for (const r of opts.rules) {
    if (ids.has(r.id)) throw new Error(`Duplicate rule id: ${r.id}`);
    ids.add(r.id);
  }
  return new HauntedKernel(opts);
}

class HauntedKernel implements Kernel {
  readonly #o: KernelOptions;
  readonly #clock: Clock;
  readonly #log: Logger;
  readonly #newId: () => string;
  readonly #specs: MetricSpecs;
  readonly #ghost: Ghost;
  readonly #proposals: ProposalStore;
  readonly #messages = new MessageStore();
  readonly #listeners = new Set<(e: KernelEvent) => void>();
  readonly #active = new Map<string, Alert>();
  readonly #resolved: Alert[] = [];
  readonly #chains = new Map<string, Promise<void>>();
  readonly #background = new Set<Promise<void>>();
  readonly #verify: VerifyOptions;
  #engine: EngineState;
  #frame: Frame | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #running = false;
  #reading = false;

  constructor(o: KernelOptions) {
    this.#o = o;
    this.#clock = o.clock ?? systemClock;
    this.#log = o.logger ?? silentLogger;
    this.#newId = o.newId ?? randomUUID;
    this.#specs = o.metrics ?? {};
    this.#ghost = new Ghost({ persona: o.persona ?? defaultPersona, logger: this.#log, ...(o.llm ? { llm: o.llm } : {}) });
    this.#proposals = new ProposalStore({
      actions: o.actions ?? {},
      clock: this.#clock,
      ...(o.proposalTtlMs !== undefined ? { ttlMs: o.proposalTtlMs } : {}),
      newId: this.#newId,
    });
    this.#verify = { intervalMs: 1_500, timeoutMs: 20_000, settleChecks: 2, ...o.verify };
    this.#engine = initialEngineState(o.rules);
  }

  get hasLlm(): boolean {
    return this.#o.llm !== undefined;
  }

  get hasSpeech(): boolean {
    return this.#o.speech !== undefined;
  }

  // -------------------------------------------------------------------------
  // Polling
  // -------------------------------------------------------------------------

  start(): void {
    if (this.#running) return;
    this.#running = true;
    const interval = this.#o.pollIntervalMs ?? 5_000;
    const loop = (): void => {
      if (!this.#running) return;
      void this.tick();
      this.#timer = setTimeout(loop, interval);
    };
    loop();
  }

  stop(): void {
    this.#running = false;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  async tick(): Promise<void> {
    if (this.#reading) {
      this.#log.warn("previous read still running; skipping tick");
      return;
    }
    this.#reading = true;
    const timeoutMs = this.#o.readTimeoutMs ?? Math.min(this.#o.pollIntervalMs ?? 5_000, 10_000);
    let input: EngineInput;
    try {
      input = { ok: true, frame: await withTimeout(timeoutMs, () => this.#o.source.read()) };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.#log.warn("source read failed", { error });
      input = { ok: false, at: this.#clock.now(), error };
    } finally {
      this.#reading = false;
    }
    this.#evaluate(input);
  }

  ingest(frame: Frame): void {
    this.#evaluate({ ok: true, frame });
  }

  #evaluate(input: EngineInput): void {
    let result;
    try {
      result = evaluate(this.#engine, input, this.#o.rules, this.#specs);
    } catch (err) {
      this.#log.error("rule evaluation failed", { err });
      return;
    }
    this.#engine = result.state;
    if (input.ok) {
      this.#frame = input.frame;
      this.#emit({ type: "frame", frame: input.frame, facts: factLines(input.frame, this.#specs) });
    }
    for (const f of result.raised) this.#enqueue(f.key, () => this.#raise(f));
    for (const f of result.resolved) this.#enqueue(f.key, () => this.#resolve(f));
    for (const p of this.#proposals.sweep()) this.#emit({ type: "proposal.updated", proposal: p });
  }

  // -------------------------------------------------------------------------
  // Alerts
  // -------------------------------------------------------------------------

  /** Events for one key run in order, so a resolve never overtakes its raise. */
  #enqueue(key: string, work: () => Promise<void>): void {
    const next = (this.#chains.get(key) ?? Promise.resolve())
      .then(work)
      .catch((err: unknown) => this.#log.error("alert processing failed", { key, err }));
    this.#chains.set(key, next);
    void next.then(() => {
      if (this.#chains.get(key) === next) this.#chains.delete(key);
    });
  }

  async #raise(f: Finding): Promise<void> {
    if (this.#active.has(f.key)) return;
    const text = await this.#ghost.alertText(f);
    const proposal = this.#alertProposal(f);
    const alert: Alert = { ...f, id: this.#newId(), message: text, status: "active" };
    if (proposal !== undefined) alert.proposalId = proposal.id;
    this.#active.set(f.key, alert);
    // The alert event goes first so listeners know the alert when its message arrives.
    this.#emit(proposal ? { type: "alert.raised", alert, proposal } : { type: "alert.raised", alert });
    this.#say("alert", text, { id: alert.id, alertId: alert.id, ...(proposal ? { proposal } : {}) });
  }

  async #resolve(f: Finding): Promise<void> {
    const alert = this.#active.get(f.key);
    if (alert === undefined) return;
    const text = this.#ghost.persona.templates.recovery(alert);
    const messageId = this.#newId();
    const resolved: Alert = {
      ...alert,
      status: "resolved",
      resolvedAt: this.#clock.now(),
      recoveryMessage: text,
      recoveryMessageId: messageId,
    };
    this.#active.delete(f.key);
    this.#resolved.push(resolved);
    if (this.#resolved.length > MAX_RESOLVED) this.#resolved.shift();
    this.#emit({ type: "alert.resolved", alert: resolved });
    this.#say("recovery", text, { id: messageId, alertId: alert.id });
    // The problem went away on its own, so its proposed fix is no longer needed.
    if (alert.proposalId !== undefined) {
      const out = this.#proposals.cancel(alert.proposalId);
      if (out.ok) this.#emit({ type: "proposal.updated", proposal: out.proposal });
    }
  }

  #alertProposal(f: Finding): Proposal | undefined {
    if (this.#o.propose === undefined) return undefined;
    try {
      const draft = this.#o.propose(f, this.#frame);
      if (draft === null) return undefined;
      return this.#createProposal(draft.action, draft.target ?? f.subjectId, draft.reason, "alert");
    } catch (err) {
      this.#log.error("proposal policy failed", { key: f.key, err });
      return undefined;
    }
  }

  /** Validates against the latest frame and the action registry. Reuses a matching pending proposal. */
  #createProposal(action: string, target: string, reason: string, source: Proposal["source"]): Proposal | undefined {
    const subject = this.#findSubject(target);
    if (subject === undefined || !this.#proposals.allows(action, subject)) {
      this.#log.debug("proposal dropped", { action, target });
      return undefined;
    }
    const existing = this.#proposals
      .list()
      .find((p) => p.status === "pending" && p.action === action && p.target === subject.id);
    if (existing !== undefined) return existing;
    const proposal = this.#proposals.create({ action, target: subject.id, reason: reason.trim().slice(0, 300), source });
    this.#emit({ type: "proposal.updated", proposal });
    return proposal;
  }

  #findSubject(idOrLabel: string): Subject | undefined {
    const subjects = this.#frame?.subjects ?? [];
    return subjects.find((s) => s.id === idOrLabel) ?? subjects.find((s) => labelOf(s) === idOrLabel);
  }

  // -------------------------------------------------------------------------
  // Chat
  // -------------------------------------------------------------------------

  async ask(question: string, history: readonly ChatTurn[] = []): Promise<GhostMessage> {
    if (this.#frame === undefined) await this.tick();
    const frame = this.#frame;
    const subjects = frame?.subjects ?? [];
    const mentioned = mentionedSubjects(question, subjects);
    const active = [...this.#active.values()];

    let context: string[] = [];
    const first = mentioned[0];
    if (first !== undefined && this.#o.source.context !== undefined) {
      try {
        context = (await this.#o.source.context(first.id)).slice(-MAX_CONTEXT_LINES);
      } catch (err) {
        this.#log.warn("context read failed", { subject: first.id, err });
      }
    }

    const facts = frame ? [...factLines(frame, this.#specs), ...alertLines(active)] : [];
    const reply = await this.#ghost.reply({
      question,
      history,
      facts,
      context,
      actions: this.#proposals.catalog(),
      fallback: this.#ghost.persona.templates.facts([...this.#fallbackLines(frame, mentioned, active), ...signsFrom(context)]),
    });

    let proposal: Proposal | undefined;
    if (reply.proposal !== undefined) {
      proposal = this.#createProposal(reply.proposal.action, reply.proposal.target, reply.proposal.reason, "chat");
    } else if (reply.origin === "template" && first !== undefined) {
      // Without the LLM, surface a pending alert proposal for the subject the user asked about.
      proposal = this.#proposals.list().find((p) => p.status === "pending" && p.target === first.id);
    }
    return this.#say("reply", reply.text, proposal ? { proposal } : {});
  }

  /** Sentences for the template reply: the ghost's own alert text first, then the facts it is based on. */
  #fallbackLines(frame: Frame | undefined, mentioned: Subject[], active: Alert[]): string[] {
    if (frame === undefined) return [];
    if (mentioned.length > 0) {
      return mentioned.flatMap((s) => {
        const hauntings = active.filter((a) => a.subjectId === s.id).map((a) => a.message);
        const line = subjectLine(s, frame.at, this.#specs);
        return hauntings.length > 0 ? [...hauntings, `What I read: ${line}.`] : [`${labelOf(s)} rests quietly. What I read: ${line}.`];
      });
    }
    if (active.length > 0) {
      return [active.length === 1 ? "A haunting stirs." : "Several hauntings stir.", ...active.map((a) => a.message)];
    }
    // No count here: every number the ghost speaks must come from the evidence, templates included.
    return ["Every watched spirit rests quietly. Ask me about any of them by name."];
  }

  // -------------------------------------------------------------------------
  // Actions
  // -------------------------------------------------------------------------

  async confirm(id: string): Promise<ConfirmResult> {
    const outcome = await this.#proposals.confirm(id);
    if (outcome.kind === "rejected") {
      if (outcome.proposal) this.#emit({ type: "proposal.updated", proposal: outcome.proposal });
      return outcome.proposal ? { ok: false, reason: outcome.reason, proposal: outcome.proposal } : { ok: false, reason: outcome.reason };
    }
    const { proposal, result } = outcome;
    this.#emit({ type: "proposal.updated", proposal });
    const label = this.#proposals.label(proposal.action);
    const t = this.#ghost.persona.templates;
    const message = this.#say("action", result.ok ? t.actionDone(proposal, label) : t.actionFailed(proposal, label, result.error), {
      proposal,
    });
    if (result.ok) this.#track(this.#verifyAction(proposal, label));
    return { ok: true, proposal, message };
  }

  cancel(id: string): ReturnType<Kernel["cancel"]> {
    const out = this.#proposals.cancel(id);
    if (out.proposal) this.#emit({ type: "proposal.updated", proposal: out.proposal });
    return out;
  }

  async #verifyAction(p: Proposal, label: string): Promise<void> {
    const expect = this.#proposals.expectation(p.action);
    if (expect === undefined) return;
    const { intervalMs, timeoutMs, settleChecks } = this.#verify;
    const attempts = Math.max(settleChecks, Math.floor(timeoutMs / intervalMs) + 1);
    let streak = 0;
    let last: Subject | undefined;
    for (let i = 1; i <= attempts; i++) {
      if (i > 1) await sleep(intervalMs);
      try {
        const frame = await this.#o.source.read();
        last = frame.subjects.find((s) => s.id === p.target);
      } catch (err) {
        this.#log.warn("recovery check read failed", { err });
        last = undefined;
      }
      streak = expect(last) ? streak + 1 : 0;
      if (streak >= settleChecks) break;
    }
    const ok = streak >= settleChecks;
    this.#say("verification", this.#ghost.persona.templates.verified(p, label, ok, last?.state), { proposal: p });
  }

  // -------------------------------------------------------------------------
  // Speech, events, state
  // -------------------------------------------------------------------------

  async speak(messageId: string): Promise<{ audio: Uint8Array; mimeType: string } | undefined> {
    const speech = this.#o.speech;
    const message = this.#messages.get(messageId);
    if (speech === undefined || message === undefined) return undefined;
    const cached = this.#messages.getAudio(messageId);
    if (cached !== undefined) return cached;
    const audio = await withTimeout(15_000, (signal) => speech.synthesize(message.text, signal));
    this.#messages.setAudio(messageId, audio);
    return audio;
  }

  on(listener: (e: KernelEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  state(): KernelState {
    const frame = this.#frame;
    return {
      ...(frame ? { frame } : {}),
      facts: frame ? factLines(frame, this.#specs) : [],
      alerts: [...this.#resolved, ...this.#active.values()],
      proposals: this.#proposals.list(),
      messages: this.#messages.recent(),
      actions: this.#proposals.catalog(),
      rules: this.#o.rules.map((r) => ({ id: r.id, description: r.description, severity: r.severity })),
    };
  }

  async idle(): Promise<void> {
    while (this.#chains.size > 0 || this.#background.size > 0) {
      await Promise.all([...this.#chains.values(), ...this.#background]);
    }
  }

  #track(p: Promise<void>): void {
    const tracked = p.catch((err: unknown) => this.#log.error("background task failed", { err }));
    this.#background.add(tracked);
    void tracked.then(() => this.#background.delete(tracked));
  }

  #say(kind: GhostMessageKind, text: string, extra: Partial<Pick<GhostMessage, "id" | "alertId" | "proposal">>): GhostMessage {
    const message: GhostMessage = { id: extra.id ?? this.#newId(), kind, text, at: this.#clock.now() };
    if (extra.alertId) message.alertId = extra.alertId;
    if (extra.proposal) message.proposal = extra.proposal;
    this.#messages.put(message);
    this.#emit({ type: "message", message });
    return message;
  }

  #emit(e: KernelEvent): void {
    for (const l of this.#listeners) {
      try {
        l(e);
      } catch (err) {
        this.#log.error("listener failed", { type: e.type, err });
      }
    }
  }
}

/** The latest error and warning lines from context, quoted verbatim so the template stays factual. */
function signsFrom(context: readonly string[]): string[] {
  const signs = context.filter((l) => /\b(error|err|warn|warning|fatal|critical)\b/i.test(l)).slice(-3);
  return signs.length === 0 ? [] : [`Recent signs in its logs: ${signs.map((l) => `"${l.trim()}"`).join("; ")}.`];
}

/** Subjects whose id or label appears in the text as a whole word, case-insensitive, longest first. */
export function mentionedSubjects(text: string, subjects: readonly Subject[]): Subject[] {
  const lower = text.toLowerCase();
  const hits: { s: Subject; len: number }[] = [];
  for (const s of subjects) {
    const names = [...new Set([s.id, labelOf(s)].map((n) => n.toLowerCase()))];
    const match = names.filter((n) => new RegExp(`(^|[^\\w-])${escapeRe(n)}($|[^\\w-])`).test(lower));
    if (match.length > 0) hits.push({ s, len: Math.max(...match.map((m) => m.length)) });
  }
  return hits.sort((a, b) => b.len - a.len).map((h) => h.s);
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
