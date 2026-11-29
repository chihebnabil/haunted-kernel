/**
 * Provider-neutral LLM and speech clients, plus OpenRouter implementations over `fetch`.
 * The kernel runs without either: alerts and replies then use deterministic templates.
 */

import type { Clock } from "./types.js";

export interface LlmRequest {
  system: string;
  messages: { role: "user" | "assistant"; content: string }[];
  maxTokens: number;
  /** Ask for a JSON object. Not every model honors it; callers must still parse defensively. */
  json: boolean;
}

export interface LlmProvider {
  complete(req: LlmRequest, signal: AbortSignal): Promise<string>;
}

export interface SpeechProvider {
  /** Returns audio bytes for `text`. */
  synthesize(text: string, signal: AbortSignal): Promise<{ audio: Uint8Array; mimeType: string }>;
}

export class TimeoutError extends Error {
  override readonly name = "TimeoutError";
  constructor(readonly timeoutMs: number) {
    super(`Request timed out after ${timeoutMs} ms`);
  }
}

export class BudgetExceededError extends Error {
  override readonly name = "BudgetExceededError";
  constructor() {
    super("Daily LLM call budget exhausted");
  }
}

/** Runs `fn` with an AbortSignal and rejects with TimeoutError at `ms`, even if `fn` ignores the signal. */
export async function withTimeout<T>(ms: number, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (!(ms > 0)) throw new TimeoutError(Math.max(0, ms || 0));
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new TimeoutError(ms));
    }, ms);
  });
  try {
    return await Promise.race([fn(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Counts calls per UTC day and rejects calls past `maxPerDay` without sending them. */
export function withDailyBudget(provider: LlmProvider, maxPerDay: number, clock: Clock): LlmProvider {
  let day = "";
  let used = 0;
  return {
    complete(req, signal) {
      const today = new Date(clock.now()).toISOString().slice(0, 10);
      if (today !== day) {
        day = today;
        used = 0;
      }
      if (used >= maxPerDay) return Promise.reject(new BudgetExceededError());
      used++;
      return provider.complete(req, signal);
    },
  };
}

export interface OpenRouterOptions {
  apiKey: string;
  baseUrl?: string;
  /** Shown to OpenRouter as the app title. */
  appName?: string;
  fetch?: typeof globalThis.fetch;
}

const DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";

/** Chat completions through OpenRouter's OpenAI-compatible API. */
export function openRouterLlm(opts: OpenRouterOptions & { model: string }): LlmProvider {
  const url = `${(opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "")}/chat/completions`;
  const doFetch = opts.fetch ?? globalThis.fetch;
  return {
    async complete(req, signal) {
      const res = await doFetch(url, {
        method: "POST",
        signal,
        headers: headers(opts),
        body: JSON.stringify({
          model: opts.model,
          messages: [{ role: "system", content: req.system }, ...req.messages],
          max_tokens: req.maxTokens,
          ...(req.json ? { response_format: { type: "json_object" } } : {}),
        }),
      });
      if (!res.ok) throw new Error(scrub(await errorText(res, "LLM"), opts.apiKey));
      const body = (await res.json()) as { choices?: { message?: { content?: unknown } }[] };
      const content = body.choices?.[0]?.message?.content;
      if (typeof content !== "string" || content.trim() === "") throw new Error("LLM returned an empty completion");
      return content;
    },
  };
}

export type SpeechFormat = "mp3" | "wav";

const SPEECH_MIME: Record<SpeechFormat, string> = { mp3: "audio/mpeg", wav: "audio/wav" };

/**
 * Text to speech through OpenRouter's OpenAI-compatible `/audio/speech` endpoint. Models differ in
 * the formats they return (Gemini TTS: wav or pcm; ElevenLabs: mp3 or pcm), so the format is configurable.
 */
export function openRouterSpeech(
  opts: OpenRouterOptions & { model: string; voice: string; instructions?: string; format?: SpeechFormat },
): SpeechProvider {
  const format = opts.format ?? "wav";
  const url = `${(opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "")}/audio/speech`;
  const doFetch = opts.fetch ?? globalThis.fetch;
  return {
    async synthesize(text, signal) {
      const res = await doFetch(url, {
        method: "POST",
        signal,
        headers: headers(opts),
        body: JSON.stringify({
          model: opts.model,
          input: text,
          voice: opts.voice,
          response_format: format,
          ...(opts.instructions?.trim() ? { instructions: opts.instructions } : {}),
        }),
      });
      if (!res.ok) throw new Error(scrub(await errorText(res, "Speech"), opts.apiKey));
      const audio = new Uint8Array(await res.arrayBuffer());
      if (audio.length === 0) throw new Error("Speech provider returned empty audio");
      return { audio, mimeType: SPEECH_MIME[format] };
    },
  };
}

function headers(opts: OpenRouterOptions): Record<string, string> {
  return {
    Authorization: `Bearer ${opts.apiKey}`,
    "Content-Type": "application/json",
    "X-Title": opts.appName ?? "Haunted Kernel",
  };
}

async function errorText(res: Response, what: string): Promise<string> {
  const base = `${what} request failed with HTTP ${res.status}`;
  try {
    const body = (await res.json()) as { error?: { message?: unknown } | string };
    const msg = typeof body.error === "string" ? body.error : body.error?.message;
    return typeof msg === "string" && msg.trim() ? `${base}: ${msg}` : base;
  } catch {
    return base;
  }
}

function scrub(text: string, secret: string): string {
  return secret.length > 0 ? text.split(secret).join("[REDACTED]") : text;
}
