/**
 * Builds the optional AI providers from environment variables, so every app configures OpenRouter
 * the same way. With no API key both providers are absent and the kernel speaks in templates.
 */

import { openRouterLlm, openRouterSpeech, withDailyBudget, type LlmProvider, type SpeechProvider } from "./llm.js";
import { systemClock, type Clock } from "./types.js";

export interface AiProviders {
  llm?: LlmProvider;
  speech?: SpeechProvider;
  /** Values to scrub from logs. */
  secrets: string[];
  /** Browser- and log-safe description, never containing the key. */
  summary: { llmModel: string | null; speechModel: string | null };
}

export const AI_DEFAULTS = {
  llmModel: "openai/gpt-4o-mini",
  speechModel: "openai/gpt-4o-mini-tts-2025-12-15",
  voice: "onyx",
  instructions: "Speak slowly in a hollow, eerie whisper, like a ghost trapped in the machine.",
  dailyLlmCalls: 600,
} as const;

export function aiFromEnv(
  env: NodeJS.ProcessEnv,
  opts: { appName: string; speech?: boolean; clock?: Clock } = { appName: "Haunted Kernel" },
): AiProviders {
  const apiKey = env.HAUNTED_OPENROUTER_API_KEY?.trim() ?? "";
  if (apiKey === "") return { secrets: [], summary: { llmModel: null, speechModel: null } };

  const base = {
    apiKey,
    appName: opts.appName,
    ...(env.HAUNTED_OPENROUTER_BASE_URL ? { baseUrl: env.HAUNTED_OPENROUTER_BASE_URL } : {}),
  };
  const llmModel = env.HAUNTED_LLM_MODEL || AI_DEFAULTS.llmModel;
  const daily = Number(env.HAUNTED_DAILY_LLM_CALLS ?? AI_DEFAULTS.dailyLlmCalls);
  const llm = withDailyBudget(
    openRouterLlm({ ...base, model: llmModel }),
    Number.isFinite(daily) && daily > 0 ? daily : AI_DEFAULTS.dailyLlmCalls,
    opts.clock ?? systemClock,
  );

  if (opts.speech === false) return { llm, secrets: [apiKey], summary: { llmModel, speechModel: null } };

  const speechModel = env.HAUNTED_TTS_MODEL || AI_DEFAULTS.speechModel;
  const speech = openRouterSpeech({
    ...base,
    model: speechModel,
    voice: env.HAUNTED_TTS_VOICE || AI_DEFAULTS.voice,
    instructions: env.HAUNTED_TTS_INSTRUCTIONS ?? AI_DEFAULTS.instructions,
  });
  return { llm, speech, secrets: [apiKey], summary: { llmModel, speechModel } };
}
