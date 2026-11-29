/**
 * Pure rule engine.
 *
 * `evaluate` takes the previous engine state and one input (a frame or a failed read) and returns
 * the next state plus the findings raised and resolved at this step. It never mutates its arguments
 * and never reads a clock: time comes from the frame. Rules keep their own memory (for example "above
 * the threshold since") inside the engine state, so they stay pure too.
 */

import { formatDuration, formatTime } from "./format.js";
import type { Evidence, Finding, Frame, MetricSpecs, Severity, Subject } from "./types.js";

export interface RuleContext {
  /** The previous successful frame, if any. */
  previous?: Frame;
  specs: MetricSpecs;
}

/** What a rule reports for one subject. The engine adds the key, rule id, and timestamps. */
export interface RuleHit {
  subject: Subject;
  measured: string;
  summary: string;
  evidence: Evidence[];
  /** Overrides the rule's default severity. */
  severity?: Severity;
}

export interface Rule<M = unknown> {
  id: string;
  description: string;
  severity: Severity;
  initialMemory(): M;
  /** Must not mutate `memory`; return a new value when it changes. */
  evaluate(frame: Frame, memory: M, ctx: RuleContext): { hits: RuleHit[]; memory: M };
}

export interface EngineState {
  previous?: Frame;
  memories: ReadonlyMap<string, unknown>;
  /** Active findings by key, as first raised. */
  active: ReadonlyMap<string, Finding>;
}

export type EngineInput = { ok: true; frame: Frame } | { ok: false; at: number; error: string };

export interface EngineResult {
  state: EngineState;
  raised: Finding[];
  resolved: Finding[];
}

export const SOURCE_RULE_ID = "source_unavailable";
export const SOURCE_SUBJECT_ID = "source";
const SOURCE_KEY = findingKey(SOURCE_RULE_ID, SOURCE_SUBJECT_ID);

export function findingKey(ruleId: string, subjectId: string): string {
  return `${ruleId}:${subjectId}`;
}

export function labelOf(subject: Subject): string {
  return subject.label ?? subject.id;
}

export function initialEngineState(rules: readonly Rule<never>[] | readonly Rule[]): EngineState {
  const memories = new Map<string, unknown>();
  for (const rule of rules as readonly Rule[]) memories.set(rule.id, rule.initialMemory());
  return { memories, active: new Map() };
}

export function evaluate(
  state: EngineState,
  input: EngineInput,
  rules: readonly Rule[],
  specs: MetricSpecs,
): EngineResult {
  if (!input.ok) return evaluateFailure(state, input);

  const { frame } = input;
  const ctx: RuleContext = state.previous === undefined ? { specs } : { previous: state.previous, specs };
  const memories = new Map<string, unknown>();
  const current = new Map<string, Finding>();

  for (const rule of rules) {
    const memory = state.memories.has(rule.id) ? state.memories.get(rule.id) : rule.initialMemory();
    const out = rule.evaluate(frame, memory, ctx);
    memories.set(rule.id, out.memory);
    for (const hit of out.hits) {
      const key = findingKey(rule.id, hit.subject.id);
      if (current.has(key)) continue;
      current.set(key, {
        key,
        ruleId: rule.id,
        subjectId: hit.subject.id,
        subjectLabel: labelOf(hit.subject),
        severity: hit.severity ?? rule.severity,
        measured: hit.measured,
        summary: hit.summary,
        evidence: hit.evidence,
        detectedAt: frame.at,
      });
    }
  }

  // A successful read always clears source_unavailable.
  const { active, raised, resolved } = diff(state.active, current);
  return { state: { previous: frame, memories, active }, raised, resolved };
}

/** A failed read only raises source_unavailable; every other finding and memory is kept. */
function evaluateFailure(state: EngineState, input: { at: number; error: string }): EngineResult {
  if (state.active.has(SOURCE_KEY)) return { state, raised: [], resolved: [] };
  const measured = input.error.trim() || "unavailable";
  const finding: Finding = {
    key: SOURCE_KEY,
    ruleId: SOURCE_RULE_ID,
    subjectId: SOURCE_SUBJECT_ID,
    subjectLabel: "data source",
    severity: "critical",
    measured,
    summary: `read failed: ${measured}`,
    evidence: [
      { label: "error", value: measured },
      { label: "failed at", value: formatTime(input.at) },
    ],
    detectedAt: input.at,
  };
  const active = new Map(state.active);
  active.set(SOURCE_KEY, finding);
  return { state: { ...state, active }, raised: [finding], resolved: [] };
}

function diff(
  previous: ReadonlyMap<string, Finding>,
  current: ReadonlyMap<string, Finding>,
): { active: Map<string, Finding>; raised: Finding[]; resolved: Finding[] } {
  const active = new Map<string, Finding>();
  const raised: Finding[] = [];
  const resolved: Finding[] = [];
  for (const [key, finding] of previous) if (!current.has(key)) resolved.push(finding);
  for (const [key, finding] of current) {
    const existing = previous.get(key);
    if (existing !== undefined) {
      active.set(key, existing);
    } else {
      active.set(key, finding);
      raised.push(finding);
    }
  }
  return { active, raised, resolved };
}

// ---------------------------------------------------------------------------
// Built-in rules
// ---------------------------------------------------------------------------

interface BaseOptions {
  id: string;
  /** Only subjects of these kinds. All kinds when omitted. */
  kinds?: readonly string[];
  severity?: Severity;
  description?: string;
}

function selects(kinds: readonly string[] | undefined, s: Subject): boolean {
  return kinds === undefined || kinds.includes(s.kind);
}

function fmt(specs: MetricSpecs, metric: string, value: number): string {
  return specs[metric]?.format(value) ?? String(value);
}

function metricLabel(specs: MetricSpecs, metric: string): string {
  return specs[metric]?.label ?? metric;
}

export interface ThresholdOptions extends BaseOptions {
  metric: string;
  /** Breach when the value is strictly above this. */
  above?: number;
  /** Breach when the value is strictly below this. */
  below?: number;
  /** Raise only after the breach has lasted this long. Default 0. */
  forMs?: number;
}

/** Metric above or below a limit, optionally sustained for `forMs`. */
export function threshold(o: ThresholdOptions): Rule<ReadonlyMap<string, number>> {
  if ((o.above === undefined) === (o.below === undefined)) {
    throw new Error(`threshold rule ${o.id}: set exactly one of "above" or "below"`);
  }
  const forMs = o.forMs ?? 0;
  const isAbove = o.above !== undefined;
  const limit = (o.above ?? o.below) as number;

  return {
    id: o.id,
    severity: o.severity ?? "warning",
    description: o.description ?? `${o.metric} ${isAbove ? "above" : "below"} ${limit}${forMs ? ` for ${formatDuration(forMs)}` : ""}`,
    initialMemory: () => new Map(),
    evaluate(frame, memory, { specs }) {
      const next = new Map<string, number>();
      const hits: RuleHit[] = [];
      for (const s of frame.subjects) {
        const value = s.metrics?.[o.metric];
        if (!selects(o.kinds, s) || value === undefined) continue;
        const breached = isAbove ? value > limit : value < limit;
        if (!breached) continue;
        const since = memory.get(s.id) ?? frame.at;
        next.set(s.id, since);
        const lasted = frame.at - since;
        if (lasted < forMs) continue;

        const measured = fmt(specs, o.metric, value);
        const limitText = fmt(specs, o.metric, limit);
        const label = metricLabel(specs, o.metric);
        const evidence: Evidence[] = [
          { label: `${labelOf(s)} ${label}`, value: measured },
          { label: isAbove ? "alert above" : "alert below", value: limitText },
        ];
        if (forMs > 0) evidence.push({ label: "sustained for", value: formatDuration(lasted) });
        hits.push({
          subject: s,
          measured,
          summary: `${label} ${isAbove ? "above" : "below"} ${limitText}${forMs > 0 ? ` for ${formatDuration(lasted)}` : ""}`,
          evidence,
        });
      }
      return { hits, memory: next };
    },
  };
}

export interface StateOptions extends BaseOptions {
  /** Raise while the subject is in one of these states. */
  states: readonly string[];
  /**
   * Raise only if the subject entered `states` from one of these (for example "exited" only after
   * "running", so containers that were never started stay quiet). Latched until the state changes.
   */
  after?: readonly string[];
}

/** Subject is in a bad state, optionally only after a specific transition. */
export function stateIs(o: StateOptions): Rule<ReadonlySet<string>> {
  return {
    id: o.id,
    severity: o.severity ?? "critical",
    description: o.description ?? `state is ${o.states.join(" or ")}`,
    initialMemory: () => new Set(),
    evaluate(frame, latch, ctx) {
      const prev = new Map(ctx.previous?.subjects.map((s) => [s.id, s.state]) ?? []);
      const next = new Set<string>();
      const hits: RuleHit[] = [];
      for (const s of frame.subjects) {
        if (!selects(o.kinds, s) || s.state === undefined || !o.states.includes(s.state)) continue;
        const before = prev.get(s.id);
        if (o.after !== undefined) {
          const entered = before !== undefined && o.after.includes(before);
          if (!latch.has(s.id) && !entered) continue;
          next.add(s.id);
        }
        const evidence: Evidence[] = [{ label: `${labelOf(s)} state`, value: s.state }];
        if (before !== undefined && before !== s.state) evidence.push({ label: "previous state", value: before });
        hits.push({ subject: s, measured: s.state, summary: `state is ${s.state}`, evidence });
      }
      return { hits, memory: next };
    },
  };
}

export interface HeartbeatOptions extends BaseOptions {
  /** Raise when the last heartbeat is older than this. */
  maxSilenceMs: number;
}

/** Subject stopped reporting. Subjects without `lastSeenAt` are ignored. */
export function missingHeartbeat(o: HeartbeatOptions): Rule<null> {
  return {
    id: o.id,
    severity: o.severity ?? "critical",
    description: o.description ?? `no heartbeat for ${formatDuration(o.maxSilenceMs)}`,
    initialMemory: () => null,
    evaluate(frame) {
      const hits: RuleHit[] = [];
      for (const s of frame.subjects) {
        if (!selects(o.kinds, s) || s.lastSeenAt === undefined) continue;
        const silence = frame.at - s.lastSeenAt;
        if (silence <= o.maxSilenceMs) continue;
        const measured = formatDuration(silence);
        hits.push({
          subject: s,
          measured,
          summary: `no heartbeat for ${formatDuration(silence)}`,
          evidence: [
            { label: `${labelOf(s)} last heartbeat`, value: formatTime(s.lastSeenAt) },
            { label: "silent for", value: formatDuration(silence) },
            { label: "limit", value: formatDuration(o.maxSilenceMs) },
          ],
        });
      }
      return { hits, memory: null };
    },
  };
}

export interface FlappingOptions extends BaseOptions {
  /** Raise when the state changed at least this many times... */
  maxChanges: number;
  /** ...within this window. */
  windowMs: number;
}

interface FlapMemory {
  last: string;
  changes: readonly number[];
}

/** Subject keeps changing state: restart loops, a relay clicking on and off. */
export function flapping(o: FlappingOptions): Rule<ReadonlyMap<string, FlapMemory>> {
  return {
    id: o.id,
    severity: o.severity ?? "warning",
    description: o.description ?? `${o.maxChanges}+ state changes in ${formatDuration(o.windowMs)}`,
    initialMemory: () => new Map(),
    evaluate(frame, memory) {
      const next = new Map<string, FlapMemory>();
      const hits: RuleHit[] = [];
      for (const s of frame.subjects) {
        if (!selects(o.kinds, s) || s.state === undefined) continue;
        const m = memory.get(s.id);
        const changes = (m?.changes ?? []).filter((t) => frame.at - t <= o.windowMs);
        if (m !== undefined && m.last !== s.state) changes.push(frame.at);
        next.set(s.id, { last: s.state, changes });
        if (changes.length < o.maxChanges) continue;
        const measured = `${changes.length} times`;
        hits.push({
          subject: s,
          measured,
          summary: `state changed ${changes.length} times in ${formatDuration(o.windowMs)}`,
          evidence: [
            { label: `${labelOf(s)} state changes`, value: String(changes.length) },
            { label: "window", value: formatDuration(o.windowMs) },
            { label: "current state", value: s.state },
          ],
        });
      }
      return { hits, memory: next };
    },
  };
}
