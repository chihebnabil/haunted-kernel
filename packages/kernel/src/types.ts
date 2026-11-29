/**
 * Core data model of the Haunted Kernel. Nothing here knows about containers, sensors, or any
 * other domain: adapters map their world onto Subjects and Frames.
 */

export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

/** One watched thing: a container, a host, a disk, a greenhouse sensor, a pump. */
export interface Subject {
  /** Stable identifier. Proposals target subjects by id. */
  id: string;
  /** Free-form category used by rules to pick subjects, e.g. "container" or "sensor". */
  kind: string;
  /** Name used in speech and alert text. Defaults to `id`. */
  label?: string;
  /** Discrete state, e.g. "running", "exited", "on". */
  state?: string;
  /** Numeric readings keyed by metric name. Formatting comes from `MetricSpec`. */
  metrics?: Record<string, number>;
  /** Epoch ms of the last heartbeat. Used by `missingHeartbeat`. */
  lastSeenAt?: number;
}

/** Everything the source saw at one moment. */
export interface Frame {
  /** Epoch ms the frame was read. */
  at: number;
  subjects: Subject[];
}

/** Where frames come from. Push-based adapters can skip `read` and call `kernel.ingest(frame)`. */
export interface Source {
  read(): Promise<Frame>;
  /**
   * Extra evidence about one subject for chat answers, for example recent log lines. Every line
   * returned here is shown to the LLM and counts as evidence for the fact guard.
   */
  context?(subjectId: string): Promise<string[]>;
}

/** How a metric is named and formatted. The same formatter feeds the UI, the LLM, and the fact guard. */
export interface MetricSpec {
  label: string;
  format: (value: number) => string;
}

export type MetricSpecs = Record<string, MetricSpec>;

export type Severity = "warning" | "critical";

/** One fact backing a finding. `value` is pre-formatted and quoted verbatim. */
export interface Evidence {
  label: string;
  value: string;
}

/** A condition a rule found true for one subject in one frame. */
export interface Finding {
  /** `${ruleId}:${subjectId}`. One active alert per key. */
  key: string;
  ruleId: string;
  subjectId: string;
  /** The subject's speech label at detection time. */
  subjectLabel: string;
  severity: Severity;
  /** The headline value, formatted, e.g. "97.3%" or "exited". Alert text must contain it verbatim. */
  measured: string;
  /** Short plain description, e.g. "cpu above 90.0% for 30 s". Used by templates. */
  summary: string;
  evidence: Evidence[];
  /** Epoch ms of the frame (or failed read) that triggered the finding. */
  detectedAt: number;
}

export interface Alert extends Finding {
  /** Unique id. Also the message id for speech. */
  id: string;
  message: string;
  status: "active" | "resolved";
  resolvedAt?: number;
  recoveryMessageId?: string;
  recoveryMessage?: string;
  proposalId?: string;
}

export type ProposalStatus = "pending" | "confirmed" | "cancelled" | "expired";

export interface Proposal {
  id: string;
  action: string;
  target: string;
  reason: string;
  source: "chat" | "alert";
  createdAt: number;
  expiresAt: number;
  status: ProposalStatus;
}

export type RejectionReason =
  | "not_found"
  | "expired"
  | "already_confirmed"
  | "already_cancelled"
  | "already_expired";

export type GhostMessageKind = "alert" | "recovery" | "reply" | "action" | "verification";

/** Everything the ghost says. Stored by id so speech can only voice kernel-written text. */
export interface GhostMessage {
  id: string;
  kind: GhostMessageKind;
  text: string;
  at: number;
  alertId?: string;
  proposal?: Proposal;
}

export interface ChatTurn {
  role: "user" | "ghost";
  text: string;
}

export interface Logger {
  debug(msg: string, data?: Record<string, unknown>): void;
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
}
