/**
 * A simulated CI/CD system: four pipelines that run build -> test -> deploy on every push, a pool
 * of runners that send heartbeats, and a job queue. Time-driven: every read advances the world by
 * the time elapsed since the previous read. Incidents can be staged from the UI.
 *
 * This file is the only place that knows what a pipeline is; the kernel only sees Subjects.
 */

import { formatTime, type Frame, type Source, type Subject } from "@haunted/kernel";

export const PIPELINES = ["web-app", "payments-api", "mobile", "infra"] as const;
export type PipelineName = (typeof PIPELINES)[number];
export const STAGES = ["build", "test", "deploy"] as const;
export type Stage = (typeof STAGES)[number];

export const INCIDENTS = {
  bad_commit: { title: "Bad commit", detail: "A pipeline's tests start failing", target: "pipeline" },
  flaky_test: { title: "Flaky test", detail: "A test passes and fails at random", target: "pipeline" },
  runner_down: { title: "Runner dies", detail: "A runner stops sending heartbeats", target: "runner" },
  push_storm: { title: "Push storm", detail: "Dozens of jobs flood the queue", target: null },
  slow_build: { title: "Slow build", detail: "A cache miss makes builds crawl", target: "pipeline" },
} as const;
export type Incident = keyof typeof INCIDENTS;

type RunState = "queued" | "running" | "passed" | "failed";
export type RunResult = "passed" | "failed" | "retried";

interface Run {
  id: number;
  commit: string;
  stage: Stage;
  /** Seconds spent in the current stage. */
  stageElapsed: number;
  /** Seconds since the run started. */
  elapsed: number;
  state: RunState;
}

interface Pipeline {
  name: PipelineName;
  /** Result of the latest finished run. Drives alerts. */
  status: "passing" | "failing";
  /** Consecutive failed runs. */
  failStreak: number;
  /** Seconds the last completed build stage took. */
  lastBuild: number;
  current?: Run;
  lastRun?: Run;
  /** Last 10 results. "retried" means the run failed and then passed on its automatic retry. */
  history: RunResult[];
  /** True while the current run is the automatic retry of a failure. */
  retrying: boolean;
  /** Seconds each stage takes. */
  stageSeconds: Record<Stage, number>;
  broken: boolean;
  /** The commit that broke the pipeline, while it is broken. */
  brokenBy?: string;
  flaky: boolean;
  slow: boolean;
  deploysPaused: boolean;
  quarantined: boolean;
  nextPushIn: number;
  log: string[];
  runCounter: number;
}

interface Runner {
  id: string;
  online: boolean;
  lastSeenAt: number;
}

const BASE_STAGE_SECONDS: Record<PipelineName, Record<Stage, number>> = {
  "web-app": { build: 3, test: 3, deploy: 2 },
  "payments-api": { build: 2, test: 4, deploy: 2 },
  mobile: { build: 4, test: 3, deploy: 3 },
  infra: { build: 2, test: 2, deploy: 3 },
};

const COMMITS = [
  "fix: null check in cart", "feat: add dark mode", "chore: bump deps", "refactor: split auth module",
  "fix: retry on 503", "feat: export to csv", "test: cover refunds", "perf: cache product list",
];

export class PipelineSimulator implements Source {
  readonly #now: () => number;
  #seed: number;
  #pipelines = new Map<PipelineName, Pipeline>();
  #runners = new Map<string, Runner>();
  #queueExtra = 0;
  #runnerPool = 3;
  #lastRead: number;

  constructor(opts: { now?: () => number; seed?: number } = {}) {
    this.#now = opts.now ?? Date.now;
    this.#seed = opts.seed ?? 4242;
    this.#lastRead = this.#now();
    this.reset();
  }

  reset(): void {
    const now = this.#now();
    this.#pipelines = new Map(
      PIPELINES.map((name, i) => [
        name,
        {
          name,
          status: "passing",
          failStreak: 0,
          lastBuild: BASE_STAGE_SECONDS[name].build,
          retrying: false,
          history: ["passed", "passed", "passed", "passed", "passed"],
          stageSeconds: { ...BASE_STAGE_SECONDS[name] },
          broken: false,
          flaky: false,
          slow: false,
          deploysPaused: false,
          quarantined: false,
          nextPushIn: 2 + i * 3,
          log: [],
          runCounter: 100 + i * 37,
        },
      ]),
    );
    this.#runnerPool = 3;
    this.#runners = new Map(["runner-1", "runner-2", "runner-3"].map((id) => [id, { id, online: true, lastSeenAt: now }]));
    this.#queueExtra = 0;
    for (const p of this.#pipelines.values()) this.#log(p, "INFO", "pipeline ready");
  }

  pipelines(): PipelineName[] {
    return [...PIPELINES];
  }

  runners(): string[] {
    return [...this.#runners.keys()];
  }

  activeIncidents(): string[] {
    const out: string[] = [];
    for (const p of this.#pipelines.values()) {
      if (p.broken) out.push(`bad_commit:${p.name}`);
      if (p.flaky && !p.quarantined) out.push(`flaky_test:${p.name}`);
      if (p.slow) out.push(`slow_build:${p.name}`);
    }
    for (const r of this.#runners.values()) if (!r.online) out.push(`runner_down:${r.id}`);
    if (this.#queueExtra > 0) out.push("push_storm");
    return out;
  }

  stage(type: Incident, target?: string): void {
    const kind = INCIDENTS[type].target;
    if (kind === "pipeline") {
      const p = this.#pipeline(target);
      if (type === "bad_commit") {
        p.broken = true;
        p.brokenBy = "feat: rewrite checkout totals";
        this.#push(p, p.brokenBy);
      }
      if (type === "flaky_test") {
        p.flaky = true;
        p.quarantined = false;
      }
      if (type === "slow_build") {
        p.slow = true;
        p.stageSeconds.build = BASE_STAGE_SECONDS[p.name].build * 5;
      }
    } else if (kind === "runner") {
      const r = this.#runners.get(target ?? "");
      if (r === undefined) throw new Error(`Unknown runner: ${target ?? "(none)"}`);
      r.online = false;
    } else {
      this.#queueExtra += 60;
    }
  }

  // ---- Actions (called only by the kernel's ProposalStore) ----

  async retry(name: string): Promise<void> {
    const p = this.#pipeline(name);
    // A retry of a genuinely broken commit fails again; the revert is what fixes it.
    this.#push(p, p.lastRun?.commit ?? "retry", true);
  }

  async revert(name: string): Promise<void> {
    const p = this.#pipeline(name);
    if (!p.broken) throw new Error(`nothing to revert on ${name}: the last commit is not the cause`);
    p.broken = false;
    this.#push(p, `revert: ${p.brokenBy ?? "last commit"}`);
    p.brokenBy = undefined;
  }

  async quarantine(name: string): Promise<void> {
    const p = this.#pipeline(name);
    p.quarantined = true;
    // Failures caused by the quarantined test no longer count against the pipeline.
    p.history = p.history.map((h) => (h === "retried" || (h === "failed" && !p.broken) ? "passed" : h));
    if (!p.broken) {
      p.failStreak = 0;
      p.status = "passing";
    }
    this.#log(p, "WARN", "test checkout.spec.ts quarantined by the operator");
  }

  async restartRunner(id: string): Promise<void> {
    const r = this.#runners.get(id);
    if (r === undefined) throw new Error(`Unknown runner: ${id}`);
    r.online = true;
    r.lastSeenAt = this.#now();
  }

  async scaleUp(): Promise<void> {
    this.#runnerPool += 3;
  }

  async clearCache(name: string): Promise<void> {
    const p = this.#pipeline(name);
    p.slow = false;
    p.stageSeconds = { ...BASE_STAGE_SECONDS[p.name] };
    this.#log(p, "INFO", "build cache rebuilt by the operator");
  }

  // ---- Source ----

  async read(): Promise<Frame> {
    const at = this.#now();
    const dt = Math.max(0, Math.min(30, (at - this.#lastRead) / 1000));
    this.#lastRead = at;
    this.#tick(dt);

    const online = [...this.#runners.values()].filter((r) => r.online).length;
    const capacity = online + Math.max(0, this.#runnerPool - 3);
    const queued = this.#queueExtra + [...this.#pipelines.values()].filter((p) => p.current?.state === "queued").length;
    // Each runner drains roughly one queued job per 5 s.
    const waitSeconds = capacity === 0 ? 600 : (queued / capacity) * 5;

    const subjects: Subject[] = [];
    for (const p of this.#pipelines.values()) {
      const passRate = (p.history.filter((h) => h !== "failed").length / Math.max(1, p.history.length)) * 100;
      const flaky = p.history.filter((h) => h === "retried").length;
      subjects.push({
        id: p.name,
        kind: "pipeline",
        state: p.status,
        metrics: { pass_rate: passRate, fail_streak: p.failStreak, flaky_runs: flaky, build_time: p.lastBuild },
      });
    }
    for (const r of this.#runners.values()) {
      if (r.online) r.lastSeenAt = at;
      subjects.push({ id: r.id, kind: "runner", state: r.online ? "online" : "offline", lastSeenAt: r.lastSeenAt });
    }
    subjects.push({ id: "queue", kind: "queue", label: "the job queue", metrics: { wait: waitSeconds, jobs: queued } });
    return { at, subjects };
  }

  /** Recent log lines of a pipeline: shown to the LLM and quoted by templates. */
  async context(subjectId: string): Promise<string[]> {
    return this.#pipelines.get(subjectId as PipelineName)?.log.slice(-40) ?? [];
  }

  /** Runners currently offline, for proposal policies. */
  offlineRunners(): string[] {
    return [...this.#runners.values()].filter((r) => !r.online).map((r) => r.id);
  }

  /** Extra detail the UI shows that the kernel does not need. */
  view(): { pipelines: PipelineView[]; runnerPool: number } {
    return {
      runnerPool: this.#runnerPool,
      pipelines: [...this.#pipelines.values()].map((p) => {
        const run = p.current ?? p.lastRun;
        return {
          name: p.name,
          history: [...p.history],
          quarantined: p.quarantined,
          ...(run ? { run: { id: run.id, commit: run.commit, stage: run.stage, state: run.state, elapsed: Math.round(run.elapsed) } } : {}),
        };
      }),
    };
  }

  // ---- Simulation ----

  #tick(dt: number): void {
    if (this.#queueExtra > 0) {
      const online = [...this.#runners.values()].filter((r) => r.online).length + Math.max(0, this.#runnerPool - 3);
      this.#queueExtra = Math.max(0, this.#queueExtra - dt * online * 0.12);
      if (this.#queueExtra < 0.5) this.#queueExtra = 0;
    }
    for (const p of this.#pipelines.values()) {
      p.nextPushIn -= dt;
      if (p.current === undefined && p.nextPushIn <= 0) this.#push(p, COMMITS[Math.floor(this.#rand() * COMMITS.length)]!);
      const run = p.current;
      if (run === undefined) continue;
      if (run.state === "queued") {
        const anyRunner = [...this.#runners.values()].some((r) => r.online) || this.#runnerPool > 3;
        if (anyRunner && this.#queueExtra < 20) run.state = "running";
        else {
          run.elapsed += dt;
          continue;
        }
      }
      run.elapsed += dt;
      run.stageElapsed += dt;
      if (run.stageElapsed < p.stageSeconds[run.stage]) continue;
      if (run.stage === "test" && this.#testsFail(p)) {
        this.#finish(p, run, "failed");
        continue;
      }
      const next = STAGES[STAGES.indexOf(run.stage) + 1];
      if (run.stage === "build") p.lastBuild = run.stageElapsed;
      this.#log(p, "INFO", `#${run.id} ${run.stage} ok (${Math.round(run.stageElapsed)} s)`);
      if (next === undefined) this.#finish(p, run, "passed");
      else {
        run.stage = next;
        run.stageElapsed = 0;
      }
    }
  }

  #testsFail(p: Pipeline): boolean {
    if (p.broken) return true;
    if (p.flaky && !p.quarantined) return !p.retrying; // fails first, passes on retry: the classic flake
    return false;
  }

  #push(p: Pipeline, commit: string, retry = false): void {
    const run: Run = { id: ++p.runCounter, commit, stage: "build", stageElapsed: 0, elapsed: 0, state: "queued" };
    p.current = run;
    p.nextPushIn = 6 + this.#rand() * 4;
    p.retrying = retry;
    this.#log(p, "INFO", `#${run.id} ${retry ? "retrying" : "started"}: ${commit}`);
  }

  #finish(p: Pipeline, run: Run, result: "passed" | "failed"): void {
    run.state = result;
    p.lastRun = run;
    p.current = undefined;
    if (result === "passed" && p.retrying && p.history.at(-1) === "failed" && !p.quarantined) {
      // The failure was not real: replace it with a pass that needed a retry.
      p.history = [...p.history.slice(0, -1), "retried"];
      this.#log(p, "WARN", `#${run.id} passed on retry; checkout.spec.ts > applies coupon looks flaky`);
    } else {
      p.history = [...p.history, result].slice(-10);
    }
    p.status = result === "passed" ? "passing" : "failing";
    p.failStreak = result === "passed" ? 0 : p.failStreak + 1;
    if (result === "failed") {
      if (p.broken) {
        this.#log(p, "ERROR", `#${run.id} test failed: checkout.spec.ts > totals include tax: expected 107.5, received 100`);
        this.#log(p, "ERROR", `#${run.id} 1 of 212 tests failed; first failure after "${p.brokenBy ?? run.commit}"`);
      } else {
        this.#log(p, "ERROR", `#${run.id} test failed: checkout.spec.ts > applies coupon: timeout after 5000 ms`);
      }
    } else {
      this.#log(p, "INFO", `#${run.id} deployed ${run.commit}`);
    }
    // Like most CI systems, a failed run is retried once automatically. Flaky tests usually pass on
    // the retry; a genuinely broken commit fails twice in a row.
    if (result === "failed" && !p.retrying) this.#push(p, run.commit, true);
  }

  #pipeline(name: string | undefined): Pipeline {
    const p = this.#pipelines.get(name as PipelineName);
    if (p === undefined) throw new Error(`Unknown pipeline: ${name ?? "(none)"}. Pipelines: ${PIPELINES.join(", ")}`);
    return p;
  }

  #log(p: Pipeline, level: string, text: string): void {
    p.log.push(`${formatTime(this.#now())} ${level} ${text}`);
    if (p.log.length > 200) p.log.shift();
  }

  #rand(): number {
    this.#seed = (this.#seed * 1664525 + 1013904223) % 2 ** 32;
    return this.#seed / 2 ** 32;
  }
}

export interface PipelineView {
  name: PipelineName;
  history: RunResult[];
  quarantined: boolean;
  run?: { id: number; commit: string; stage: Stage; state: RunState; elapsed: number };
}
