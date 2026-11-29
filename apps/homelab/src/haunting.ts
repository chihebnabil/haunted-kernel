/**
 * Everything homelab-specific the kernel needs: metric formatting, rules, actions, the proposal
 * policy, and the persona. The rest of the app is transport and UI.
 */

import {
  definePersona,
  formatBytes,
  formatPercent,
  stateIs,
  threshold,
  type ActionRegistry,
  type Finding,
  type KernelOptions,
  type MetricSpecs,
  type ProposalDraft,
  type Rule,
  type RuleHit,
} from "@haunted/kernel";
import type { HomelabSimulator } from "./simulator.js";

export const THRESHOLDS = { cpuPercent: 90, cpuDurationMs: 30_000, memoryPercent: 90, diskPercent: 90 };

export const metrics: MetricSpecs = {
  cpu: { label: "cpu", format: formatPercent },
  memory: { label: "memory", format: formatPercent },
  mem: { label: "memory", format: formatBytes },
  used: { label: "used", format: formatPercent },
};

/**
 * A custom rule, to show that adapters can add their own next to the built-ins: a container that
 * was not in the previous frame and already burns CPU. Latched while it stays hot.
 */
function newHotContainer(limit: number): Rule<ReadonlySet<string>> {
  return {
    id: "new_container_cpu",
    severity: "warning",
    description: `Unknown container above ${limit}% CPU`,
    initialMemory: () => new Set(),
    evaluate(frame, latch, { previous }) {
      const seen = new Set(previous?.subjects.map((s) => s.id));
      const next = new Set<string>();
      const hits: RuleHit[] = [];
      for (const s of frame.subjects) {
        const cpu = s.metrics?.cpu;
        if (s.kind !== "container" || cpu === undefined || cpu <= limit) continue;
        const isNew = previous !== undefined && !seen.has(s.id);
        if (!isNew && !latch.has(s.id)) continue;
        next.add(s.id);
        const measured = formatPercent(cpu);
        hits.push({
          subject: s,
          measured,
          summary: `an unfamiliar container burning cpu at ${measured}`,
          evidence: [
            { label: `${s.id} cpu`, value: measured },
            { label: "limit", value: formatPercent(limit) },
          ],
        });
      }
      return { hits, memory: next };
    },
  };
}

export const rules = [
  threshold({ id: "host_cpu", kinds: ["host"], metric: "cpu", above: THRESHOLDS.cpuPercent, forMs: THRESHOLDS.cpuDurationMs, description: "Host CPU above 90% for 30 s" }),
  threshold({ id: "host_memory", kinds: ["host"], metric: "memory", above: THRESHOLDS.memoryPercent, description: "Host memory above 90%" }),
  threshold({ id: "disk", kinds: ["filesystem"], metric: "used", above: THRESHOLDS.diskPercent, description: "Filesystem above 90% full" }),
  stateIs({ id: "container_exited", kinds: ["container"], states: ["exited"], after: ["running"], description: "Container crashed after running" }),
  stateIs({ id: "container_restarting", kinds: ["container"], states: ["restarting"], description: "Container stuck restarting" }),
  newHotContainer(THRESHOLDS.cpuPercent),
];

export function actions(sim: HomelabSimulator): ActionRegistry {
  const isContainer = (s: { kind: string }) => s.kind === "container";
  return {
    restart: {
      label: "Restart",
      description: "restart a container (target: container id)",
      appliesTo: isContainer,
      run: (name) => sim.restart(name),
      expect: (s) => s?.state === "running",
    },
    stop: {
      label: "Stop",
      description: "stop a container (target: container id)",
      appliesTo: isContainer,
      run: (name) => sim.stop(name),
      expect: (s) => s === undefined || s.state !== "running",
    },
  };
}

export function propose(f: Finding): ProposalDraft | null {
  switch (f.ruleId) {
    case "container_exited":
      return { action: "restart", reason: `Restore exited container ${f.subjectId}.` };
    case "container_restarting":
      return { action: "restart", reason: `Break the restart loop of ${f.subjectId}.` };
    case "new_container_cpu":
      return { action: "stop", reason: `Stop the unfamiliar high-cpu container ${f.subjectId}.` };
    default:
      return null;
  }
}

export const persona = definePersona({
  identity: "You are the ghost in the machine, haunting a homelab of containers, disks, and a tired host.",
  style: "Speak in an eerie ghost voice with short spooky metaphors (vessels, spirits, the dark), but stay clear and useful to a sysadmin.",
  templates: {
    alert: (f) => {
      switch (f.ruleId) {
        case "host_cpu":
          return `A strange process is haunting the CPU. The host CPU burns at ${f.measured} and will not rest.`;
        case "host_memory":
          return `A hungry spirit grips the host memory. Its burden has risen to ${f.measured}.`;
        case "disk":
          return `A shadow crowds ${f.subjectLabel}. Its usage has risen to ${f.measured}.`;
        case "container_exited":
          return `The spirit of ${f.subjectLabel} has left its vessel. It now lies ${f.measured} in the dark.`;
        case "container_restarting":
          return `The spirit of ${f.subjectLabel} is trapped in a loop. It remains ${f.measured} in the dark.`;
        case "new_container_cpu":
          return `An unfamiliar spirit haunts ${f.subjectLabel}. Its CPU burns at ${f.measured}.`;
        default:
          return `The data source has vanished into static. It whispers ${f.measured}.`;
      }
    },
  },
});

export type HomelabKernelOptions = Pick<KernelOptions, "rules" | "metrics" | "actions" | "propose" | "persona">;

export function homelabHaunting(sim: HomelabSimulator): HomelabKernelOptions {
  return { rules, metrics, actions: actions(sim), propose, persona };
}
