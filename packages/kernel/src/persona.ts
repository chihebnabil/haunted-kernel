/**
 * The ghost's voice. Adapters override any part; every template is deterministic and quotes facts
 * verbatim, so it is always a safe fallback when the LLM is missing, slow, or makes numbers up.
 */

import type { Finding, Proposal } from "./types.js";

export interface PersonaTemplates {
  /** Alert text. Must contain `f.subjectLabel` and `f.measured` verbatim, at most 40 words. */
  alert(f: Finding): string;
  recovery(f: Finding): string;
  actionDone(p: Proposal, actionLabel: string): string;
  actionFailed(p: Proposal, actionLabel: string, error: string): string;
  verified(p: Proposal, actionLabel: string, ok: boolean, state: string | undefined): string;
  /** Chat fallback built from fact lines. */
  facts(lines: readonly string[]): string;
}

export interface Persona {
  /** Who is speaking and what it haunts, used at the top of every system prompt. */
  identity: string;
  /** Tone instructions for the LLM. */
  style: string;
  templates: PersonaTemplates;
}

const OPENERS: Record<Finding["severity"], string> = {
  warning: "A cold draft stirs.",
  critical: "The lights flicker and die.",
};

export const defaultTemplates: PersonaTemplates = {
  alert: (f) =>
    `${OPENERS[f.severity]} ${f.subjectLabel} is haunted: ${f.summary}${f.summary.includes(f.measured) ? "" : `, now ${f.measured}`}.`,
  recovery: (f) => `The haunting of ${f.subjectLabel} has lifted. The machine breathes easy again.`,
  actionDone: (p, label) => `The machine accepted the ritual. ${label} ${p.target} is done.`,
  actionFailed: (p, label, error) => `The ritual failed. ${label} ${p.target} was refused: ${error}`,
  verified: (p, label, ok, state) =>
    ok
      ? `${p.target} answered the call after ${label.toLowerCase()}${state ? ` and is ${state}` : ""}. The spirits are calm.`
      : `${p.target} did not settle after ${label.toLowerCase()}${state ? `; it is ${state}` : ""}. Something still lingers.`,
  facts: (lines) =>
    lines.length === 0 ? "The machine is silent. I sense nothing at all." : `I can only whisper what I see. ${lines.join(". ")}.`,
};

export const defaultPersona: Persona = {
  identity: "You are the ghost in the machine.",
  style: "Speak in an eerie ghost voice with short, spooky metaphors, but stay clear and useful.",
  templates: defaultTemplates,
};

export function definePersona(p: Partial<Omit<Persona, "templates">> & { templates?: Partial<PersonaTemplates> }): Persona {
  return {
    identity: p.identity ?? defaultPersona.identity,
    style: p.style ?? defaultPersona.style,
    templates: { ...defaultTemplates, ...p.templates },
  };
}
