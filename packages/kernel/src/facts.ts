/**
 * Fact sheet and fact guard.
 *
 * The fact sheet renders a frame as one line per subject using the shared metric formatters. The
 * LLM sees these lines, and the fact guard derives its allowed numbers from the same lines plus any
 * other evidence (alert evidence, context lines, the user's question). A reply that contains any
 * number not present in that evidence is rejected.
 */

import { formatDuration } from "./format.js";
import type { Alert, Finding, Frame, MetricSpecs, Subject } from "./types.js";

/** One line per subject, e.g. "container plex: running, cpu 12.3%, memory 512.0 MiB". */
export function factLines(frame: Frame, specs: MetricSpecs): string[] {
  return frame.subjects.map((s) => subjectLine(s, frame.at, specs));
}

export function subjectLine(s: Subject, at: number, specs: MetricSpecs): string {
  const parts: string[] = [];
  if (s.state !== undefined) parts.push(s.state);
  for (const [metric, value] of Object.entries(s.metrics ?? {})) {
    const spec = specs[metric];
    parts.push(`${spec?.label ?? metric} ${spec ? spec.format(value) : String(value)}`);
  }
  if (s.lastSeenAt !== undefined) parts.push(`last heartbeat ${formatDuration(Math.max(0, at - s.lastSeenAt))} ago`);
  return `${factName(s)}: ${parts.join(", ") || "no readings"}`;
}

/** "the tomatoes bed" when a label is set, otherwise "container plex", or just "host" when kind and id match. */
function factName(s: Subject): string {
  if (s.label !== undefined && s.label !== s.id) return s.label;
  return s.kind === s.id ? s.id : `${s.kind} ${s.id}`;
}

export function findingLines(f: Finding): string[] {
  return [
    `${f.severity} ${f.ruleId} on ${f.subjectLabel}: ${f.summary} (measured ${f.measured})`,
    ...f.evidence.map((e) => `  ${e.label}: ${e.value}`),
  ];
}

export function alertLines(alerts: readonly Alert[]): string[] {
  return alerts.filter((a) => a.status === "active").flatMap(findingLines);
}

// ---------------------------------------------------------------------------
// Fact guard
// ---------------------------------------------------------------------------

/**
 * A number, optionally with a unit. Digits glued to identifiers ("x13", "sensor-3") are skipped, so
 * names are not mistaken for quantities. Units are lower-cased and whitespace is removed, so
 * "512.0 MiB" equals "512.0mib", while "97.3%" and "97%" differ.
 */
const QUANTITY_RE =
  /(?<![\w.-])(-?\d+(?:\.\d+)?)(?:\s?(%|°[CF]|[KMGT]i?B|bytes|ms|s|min|h|V|W|lux|ppm)(?![A-Za-z]))?(?![\w%°])/g;

export interface Quantity {
  number: string;
  unit: string;
}

export function extractQuantities(text: string): Quantity[] {
  const out: Quantity[] = [];
  for (const m of text.matchAll(QUANTITY_RE)) {
    out.push({ number: m[1] ?? "", unit: (m[2] ?? "").toLowerCase() });
  }
  return out;
}

export interface AllowedQuantities {
  /** "97.3%" style tokens. */
  withUnit: ReadonlySet<string>;
  /** Every bare number seen anywhere in the evidence. */
  numbers: ReadonlySet<string>;
}

export function allowedQuantities(texts: readonly string[]): AllowedQuantities {
  const withUnit = new Set<string>();
  const numbers = new Set<string>();
  for (const text of texts) {
    for (const q of extractQuantities(text)) {
      numbers.add(q.number);
      if (q.unit) withUnit.add(q.number + q.unit);
    }
  }
  return { withUnit, numbers };
}

export type GuardResult = { ok: true } | { ok: false; invalid: string[] };

/**
 * `ok` when every quantity in `reply` is backed by evidence: a number with a unit must match a
 * number with the same unit, a bare number must match any number in the evidence.
 */
export function factGuard(reply: string, allowed: AllowedQuantities): GuardResult {
  const invalid = new Set<string>();
  for (const q of extractQuantities(reply)) {
    const ok = q.unit ? allowed.withUnit.has(q.number + q.unit) : allowed.numbers.has(q.number);
    if (!ok) invalid.add(q.number + q.unit);
  }
  return invalid.size === 0 ? { ok: true } : { ok: false, invalid: [...invalid] };
}
