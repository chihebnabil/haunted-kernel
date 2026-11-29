/**
 * Proposed actions that run only after explicit human confirmation.
 *
 * Pure functions hold every state transition. `ProposalStore` wraps them, reads the injected clock,
 * and is the only holder of the action handlers: nothing else in the kernel can call `run`, so no
 * LLM output, alert, or route can act without a confirmed proposal. Each proposal runs at most once
 * and expires after its TTL.
 */

import { randomUUID } from "node:crypto";
import type { Clock, Proposal, RejectionReason, Subject } from "./types.js";

export const DEFAULT_PROPOSAL_TTL_MS = 5 * 60_000;

export interface ActionSpec {
  /** Short human label, e.g. "Restart". */
  label: string;
  /** One line for the LLM prompt, e.g. "restart a container". */
  description: string;
  /** Which subjects this action may target. Any subject when omitted. */
  appliesTo?(subject: Subject): boolean;
  /** Performs the action. Reachable only through `ProposalStore.confirm`. */
  run(target: string): Promise<void>;
  /**
   * Optional recovery check. After a successful run the kernel re-reads the source until this
   * returns true on consecutive frames, then reports whether the action worked.
   */
  expect?(subject: Subject | undefined): boolean;
}

export type ActionRegistry = Record<string, ActionSpec>;

export type ActionResult = { ok: true } | { ok: false; error: string };

// ---------------------------------------------------------------------------
// Pure state
// ---------------------------------------------------------------------------

export interface ProposalState {
  readonly proposals: ReadonlyMap<string, Proposal>;
}

export type ConfirmDecision =
  | { kind: "execute"; proposal: Proposal }
  | { kind: "rejected"; reason: RejectionReason; proposal?: Proposal };

export function initialProposalState(): ProposalState {
  return { proposals: new Map() };
}

export function addProposal(s: ProposalState, p: Proposal): ProposalState {
  if (s.proposals.has(p.id)) throw new Error(`Duplicate proposal id: ${p.id}`);
  return put(s, { ...p, status: "pending" });
}

/**
 * A pending proposal inside its TTL becomes `confirmed` in the returned state before anything runs,
 * so a second confirm is rejected. The TTL boundary is inclusive.
 */
export function confirmProposal(
  s: ProposalState,
  id: string,
  now: number,
): { state: ProposalState; decision: ConfirmDecision } {
  const p = s.proposals.get(id);
  if (p === undefined) return { state: s, decision: { kind: "rejected", reason: "not_found" } };
  if (p.status !== "pending") return { state: s, decision: { kind: "rejected", reason: terminal(p.status), proposal: p } };
  if (now > p.expiresAt) {
    const expired: Proposal = { ...p, status: "expired" };
    return { state: put(s, expired), decision: { kind: "rejected", reason: "expired", proposal: expired } };
  }
  const confirmed: Proposal = { ...p, status: "confirmed" };
  return { state: put(s, confirmed), decision: { kind: "execute", proposal: confirmed } };
}

export function cancelProposal(
  s: ProposalState,
  id: string,
): { state: ProposalState; decision: { ok: true; proposal: Proposal } | { ok: false; reason: RejectionReason; proposal?: Proposal } } {
  const p = s.proposals.get(id);
  if (p === undefined) return { state: s, decision: { ok: false, reason: "not_found" } };
  if (p.status !== "pending") return { state: s, decision: { ok: false, reason: terminal(p.status), proposal: p } };
  const cancelled: Proposal = { ...p, status: "cancelled" };
  return { state: put(s, cancelled), decision: { ok: true, proposal: cancelled } };
}

/** Marks every pending proposal past its TTL as expired. */
export function expireProposals(s: ProposalState, now: number): { state: ProposalState; expired: Proposal[] } {
  const expired: Proposal[] = [];
  let state = s;
  for (const p of s.proposals.values()) {
    if (p.status === "pending" && now > p.expiresAt) {
      const e: Proposal = { ...p, status: "expired" };
      state = put(state, e);
      expired.push(e);
    }
  }
  return { state, expired };
}

function put(s: ProposalState, p: Proposal): ProposalState {
  const next = new Map(s.proposals);
  next.set(p.id, p);
  return { proposals: next };
}

function terminal(status: Exclude<Proposal["status"], "pending">): RejectionReason {
  switch (status) {
    case "confirmed":
      return "already_confirmed";
    case "cancelled":
      return "already_cancelled";
    case "expired":
      return "already_expired";
  }
}

// ---------------------------------------------------------------------------
// Stateful wrapper
// ---------------------------------------------------------------------------

export interface NewProposal {
  action: string;
  target: string;
  reason: string;
  source: Proposal["source"];
}

export type ConfirmOutcome =
  | { kind: "executed"; proposal: Proposal; result: ActionResult }
  | { kind: "rejected"; reason: RejectionReason; proposal?: Proposal };

/** Read-only view of an action for prompts and validation. Never includes `run`. */
export interface ActionInfo {
  name: string;
  label: string;
  description: string;
}

const MAX_KEPT = 200;

export class ProposalStore {
  #state: ProposalState = initialProposalState();
  /** The only reference to the action handlers. Never exposed. */
  readonly #actions: ActionRegistry;
  readonly #clock: Clock;
  readonly #ttlMs: number;
  readonly #newId: () => string;

  constructor(deps: { actions: ActionRegistry; clock: Clock; ttlMs?: number; newId?: () => string }) {
    this.#actions = { ...deps.actions };
    this.#clock = deps.clock;
    this.#ttlMs = deps.ttlMs ?? DEFAULT_PROPOSAL_TTL_MS;
    this.#newId = deps.newId ?? randomUUID;
  }

  catalog(): ActionInfo[] {
    return Object.entries(this.#actions).map(([name, a]) => ({ name, label: a.label, description: a.description }));
  }

  /** True when `action` exists and may target `subject`. */
  allows(action: string, subject: Subject | undefined): boolean {
    const spec = Object.hasOwn(this.#actions, action) ? this.#actions[action] : undefined;
    if (spec === undefined || subject === undefined) return false;
    return spec.appliesTo?.(subject) ?? true;
  }

  expectation(action: string): ((s: Subject | undefined) => boolean) | undefined {
    const spec = this.#actions[action];
    return spec?.expect?.bind(spec);
  }

  label(action: string): string {
    return this.#actions[action]?.label ?? action;
  }

  create(input: NewProposal): Proposal {
    if (!Object.hasOwn(this.#actions, input.action)) throw new Error(`Unknown action: ${input.action}`);
    const now = this.#clock.now();
    const p: Proposal = { id: this.#newId(), ...input, createdAt: now, expiresAt: now + this.#ttlMs, status: "pending" };
    this.#state = addProposal(this.#state, p);
    this.#trim();
    return p;
  }

  /** Commits `confirmed` synchronously, then runs the action. Never throws. */
  async confirm(id: string): Promise<ConfirmOutcome> {
    const { state, decision } = confirmProposal(this.#state, id, this.#clock.now());
    this.#state = state;
    if (decision.kind === "rejected") {
      return decision.proposal ? { kind: "rejected", reason: decision.reason, proposal: decision.proposal } : { kind: "rejected", reason: decision.reason };
    }
    const p = decision.proposal;
    const spec = this.#actions[p.action];
    let result: ActionResult;
    try {
      if (spec === undefined) throw new Error(`Unknown action: ${p.action}`);
      await spec.run(p.target);
      result = { ok: true };
    } catch (err) {
      result = { ok: false, error: err instanceof Error && err.message ? err.message : String(err) };
    }
    return { kind: "executed", proposal: p, result };
  }

  cancel(id: string): { ok: true; proposal: Proposal } | { ok: false; reason: RejectionReason; proposal?: Proposal } {
    const { state, decision } = cancelProposal(this.#state, id);
    this.#state = state;
    return decision;
  }

  /** Expires stale proposals and returns the ones that changed. */
  sweep(): Proposal[] {
    const { state, expired } = expireProposals(this.#state, this.#clock.now());
    this.#state = state;
    return expired;
  }

  get(id: string): Proposal | undefined {
    return this.#state.proposals.get(id);
  }

  list(): Proposal[] {
    return [...this.#state.proposals.values()];
  }

  /** Drops the oldest settled proposals beyond MAX_KEPT. Pending ones are never dropped. */
  #trim(): void {
    if (this.#state.proposals.size <= MAX_KEPT) return;
    const next = new Map(this.#state.proposals);
    for (const [id, p] of next) {
      if (next.size <= MAX_KEPT) break;
      if (p.status !== "pending") next.delete(id);
    }
    this.#state = { proposals: next };
  }
}
