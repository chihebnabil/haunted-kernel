/**
 * Everything CI-specific the kernel needs: metric formatting, rules, actions, the proposal policy,
 * and the persona. The rest of the app is transport and UI.
 */

import {
  definePersona,
  formatPercent,
  formatUnit,
  missingHeartbeat,
  threshold,
  type ActionRegistry,
  type Finding,
  type KernelOptions,
  type MetricSpecs,
  type ProposalDraft,
  type Rule,
  type RuleHit,
} from "@haunted/kernel";
import type { PipelineSimulator } from "./simulator.js";

export const LIMITS = {
  failStreak: 2,
  runnerSilenceMs: 15_000,
  queueWaitSeconds: 60,
  queueForMs: 6_000,
  /** A build counts as slow at this multiple of its own baseline. */
  slowFactor: 2.5,
};

const count = (singular: string, plural = `${singular}s`) => (n: number) => `${Math.round(n)} ${n === 1 ? singular : plural}`;

export const metrics: MetricSpecs = {
  pass_rate: { label: "pass rate", format: formatPercent },
  fail_streak: { label: "fail streak", format: (n) => String(Math.round(n)) },
  flaky_runs: { label: "flaky runs", format: (n) => String(Math.round(n)) },
  build_time: { label: "build time", format: formatUnit(" s", 0) },
  wait: { label: "queue wait", format: formatUnit(" s", 0) },
  jobs: { label: "queued", format: count("job") },
};

interface Baseline {
  /** Exponentially weighted average of normal build times, in seconds. */
  avg: number;
  slow: boolean;
}

/**
 * Custom rule: a build is slow when it takes `factor` times longer than that pipeline's own recent
 * normal builds. Each pipeline learns its own baseline, so a 3 s pipeline and a 12 s pipeline are
 * judged fairly. The baseline is engine memory, so the rule stays pure.
 */
function buildRegression(factor: number): Rule<ReadonlyMap<string, Baseline>> {
  return {
    id: "slow_build",
    severity: "warning",
    description: `Build ${factor}× slower than its usual time`,
    initialMemory: () => new Map(),
    evaluate(frame, memory) {
      const next = new Map<string, Baseline>();
      const hits: RuleHit[] = [];
      for (const s of frame.subjects) {
        const t = s.metrics?.build_time;
        if (s.kind !== "pipeline" || t === undefined) continue;
        const base = memory.get(s.id) ?? { avg: t, slow: false };
        const slow = t > base.avg * factor;
        // Only normal builds move the baseline, so a regression cannot become the new normal.
        next.set(s.id, { avg: slow ? base.avg : base.avg * 0.8 + t * 0.2, slow });
        if (!slow) continue;
        const measured = metrics.build_time!.format(t);
        const usual = metrics.build_time!.format(base.avg);
        hits.push({
          subject: s,
          measured,
          summary: `build took ${measured}, usually ${usual}`,
          evidence: [
            { label: `${s.id} last build`, value: measured },
            { label: "usual build", value: usual },
            { label: "alert at", value: `${factor}×` },
          ],
        });
      }
      return { hits, memory: next };
    },
  };
}

export const rules = [
  threshold({
    id: "pipeline_broken",
    kinds: ["pipeline"],
    metric: "fail_streak",
    above: LIMITS.failStreak - 1,
    severity: "critical",
    description: `${LIMITS.failStreak}+ failed runs in a row`,
  }),
  threshold({
    id: "flaky_tests",
    kinds: ["pipeline"],
    metric: "flaky_runs",
    above: 0,
    description: "A run passed only after a retry",
  }),
  missingHeartbeat({
    id: "runner_silent",
    kinds: ["runner"],
    maxSilenceMs: LIMITS.runnerSilenceMs,
    description: "Runner silent for 15 s",
  }),
  threshold({
    id: "queue_backlog",
    kinds: ["queue"],
    metric: "wait",
    above: LIMITS.queueWaitSeconds,
    forMs: LIMITS.queueForMs,
    description: `Queue wait above ${LIMITS.queueWaitSeconds} s`,
  }),
  buildRegression(LIMITS.slowFactor),
];

export function actions(sim: PipelineSimulator): ActionRegistry {
  const pipeline = (s: { kind: string }) => s.kind === "pipeline";
  return {
    revert: {
      label: "Revert",
      description: "revert the latest commit of a broken pipeline and re-run it (target: pipeline id)",
      appliesTo: pipeline,
      run: (id) => sim.revert(id),
      expect: (s) => s?.state === "passing",
    },
    retry: {
      label: "Retry",
      description: "re-run the latest commit of a pipeline (target: pipeline id)",
      appliesTo: pipeline,
      run: (id) => sim.retry(id),
      expect: (s) => s?.state === "passing",
    },
    quarantine: {
      label: "Quarantine test",
      description: "quarantine the flaky test so it stops failing the pipeline (target: pipeline id)",
      appliesTo: pipeline,
      run: (id) => sim.quarantine(id),
      expect: (s) => s?.state === "passing" && (s.metrics?.flaky_runs ?? 1) === 0,
    },
    clear_cache: {
      label: "Rebuild cache",
      description: "rebuild the build cache of a slow pipeline (target: pipeline id)",
      appliesTo: pipeline,
      run: (id) => sim.clearCache(id),
    },
    restart_runner: {
      label: "Restart runner",
      description: "restart a runner that stopped sending heartbeats (target: runner id)",
      appliesTo: (s) => s.kind === "runner",
      run: (id) => sim.restartRunner(id),
      expect: (s) => s?.state === "online",
    },
    scale_up: {
      label: "Add 3 runners",
      description: "add three runners to drain the job queue (target: queue)",
      appliesTo: (s) => s.kind === "queue",
      run: () => sim.scaleUp(),
      expect: (s) => (s?.metrics?.wait ?? Infinity) <= LIMITS.queueWaitSeconds,
    },
  };
}

export function propose(f: Finding): ProposalDraft | null {
  switch (f.ruleId) {
    case "pipeline_broken":
      return { action: "revert", reason: `${f.subjectId} failed ${f.measured} runs in a row; the latest commit is the likely cause.` };
    case "flaky_tests":
      return { action: "quarantine", reason: `A test in ${f.subjectId} fails, then passes on retry.` };
    case "runner_silent":
      return { action: "restart_runner", reason: `${f.subjectId} has sent no heartbeat for ${f.measured}.` };
    case "queue_backlog":
      return { action: "scale_up", reason: `Jobs wait ${f.measured} before a runner picks them up.` };
    case "slow_build":
      return { action: "clear_cache", reason: `${f.subjectId}: ${f.summary}. A cold cache is the usual cause.` };
    default:
      return null;
  }
}

export const persona = definePersona({
  identity: "You are the ghost of a release engineer who never got to go home, haunting this CI/CD system.",
  style:
    "Speak in a dry, weary, spooky voice with images of curses, séances, and builds that will not die, but stay precise and useful to developers.",
  templates: {
    alert: (f) => {
      switch (f.ruleId) {
        case "pipeline_broken":
          return `A curse has fallen on ${f.subjectLabel}. It has failed ${f.measured} times in a row, and the retries will not lift it.`;
        case "flaky_tests":
          return `Something flickers in ${f.subjectLabel}. A test dies, then rises again on retry. It happened in ${f.measured} of its recent runs.`;
        case "runner_silent":
          return `${f.subjectLabel} has gone cold. Not a heartbeat for ${f.measured}.`;
        case "queue_backlog":
          return `${capitalize(f.subjectLabel)} is crowded with restless souls. Each one waits ${f.measured} for a runner.`;
        case "slow_build":
          return `${f.subjectLabel} drags its chains. Its build took ${f.measured}, far longer than it should.`;
        default:
          return `${capitalize(f.subjectLabel)} has gone dark to me. I hear only ${f.measured}.`;
      }
    },
    recovery: (f) => `The curse on ${f.subjectLabel} has lifted. The builds rest.`,
    actionDone: (p, label) => `The ritual is cast: ${label.toLowerCase()} on ${p.target}. Now we wait and watch.`,
    actionFailed: (p, label, error) => `The ritual failed. ${label} on ${p.target} was refused: ${error}`,
    verified: (p, label, ok, state) =>
      ok
        ? `${p.target} is clean after ${label.toLowerCase()}${state ? ` and ${state}` : ""}. The spirits rest.`
        : `${p.target} has not settled after ${label.toLowerCase()}${state ? `; it is still ${state}` : ""}. Something lingers.`,
  },
});

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function pipelineHaunting(sim: PipelineSimulator): Pick<KernelOptions, "rules" | "metrics" | "actions" | "propose" | "persona" | "verify"> {
  // Pipelines take seconds to re-run, so recovery checks wait longer than the default 20 s.
  return { rules, metrics, actions: actions(sim), propose, persona, verify: { intervalMs: 2_000, timeoutMs: 45_000, settleChecks: 2 } };
}
