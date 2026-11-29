/** Greenhouse-specific kernel configuration: metrics, rules, actions, proposal policy, persona. */

import {
  definePersona,
  flapping,
  formatPercent,
  formatUnit,
  missingHeartbeat,
  threshold,
  type ActionRegistry,
  type Finding,
  type KernelOptions,
  type MetricSpecs,
  type ProposalDraft,
} from "@haunted/kernel";
import type { GreenhouseSimulator } from "./greenhouse.js";

export const LIMITS = { hotC: 32, hotForMs: 10_000, drySoil: 25, silenceMs: 10_000, flapChanges: 4, flapWindowMs: 30_000 };

export const metrics: MetricSpecs = {
  temp: { label: "temperature", format: formatUnit("°C") },
  humidity: { label: "humidity", format: formatPercent },
  soil: { label: "soil moisture", format: formatPercent },
};

export const rules = [
  threshold({ id: "heat", kinds: ["bed"], metric: "temp", above: LIMITS.hotC, forMs: LIMITS.hotForMs, description: "Bed above 32 °C for 10 s" }),
  threshold({ id: "dry_soil", kinds: ["bed"], metric: "soil", below: LIMITS.drySoil, description: "Soil moisture below 25%" }),
  missingHeartbeat({ id: "sensor_silent", kinds: ["bed"], maxSilenceMs: LIMITS.silenceMs, description: "Sensor silent for 10 s" }),
  flapping({ id: "pump_flapping", kinds: ["pump"], maxChanges: LIMITS.flapChanges, windowMs: LIMITS.flapWindowMs, description: "Pump switched 4+ times in 30 s" }),
];

export function actions(gh: GreenhouseSimulator): ActionRegistry {
  const bed = (s: { kind: string }) => s.kind === "bed";
  return {
    open_vent: {
      label: "Open vent",
      description: "open the roof vent over a bed to cool it (target: bed id)",
      appliesTo: bed,
      run: (id) => gh.openVent(id),
      expect: (s) => (s?.metrics?.temp ?? Infinity) <= LIMITS.hotC,
    },
    water: {
      label: "Water",
      description: "run the pump to water a bed (target: bed id)",
      appliesTo: bed,
      run: (id) => gh.water(id),
      expect: (s) => (s?.metrics?.soil ?? 0) >= LIMITS.drySoil,
    },
    reboot: {
      label: "Reboot sensor",
      description: "power-cycle the sensor of a bed that stopped reporting (target: bed id)",
      appliesTo: bed,
      run: (id) => gh.reboot(id),
      expect: (s) => s?.state === "online",
    },
    lock_pump: {
      label: "Lock pump",
      description: "lock the irrigation pump off to stop it flapping (target: pump)",
      appliesTo: (s) => s.kind === "pump",
      run: () => gh.lockPump(),
      expect: (s) => s?.state === "locked",
    },
  };
}

export function propose(f: Finding): ProposalDraft | null {
  switch (f.ruleId) {
    case "heat":
      return { action: "open_vent", reason: `Cool ${f.subjectLabel}, now at ${f.measured}.` };
    case "dry_soil":
      return { action: "water", reason: `Soil moisture in ${f.subjectLabel} fell to ${f.measured}.` };
    case "sensor_silent":
      return { action: "reboot", reason: `The sensor in ${f.subjectLabel} has been silent for ${f.measured}.` };
    case "pump_flapping":
      return { action: "lock_pump", reason: `The pump switched ${f.measured} within the window.` };
    default:
      return null;
  }
}

export const persona = definePersona({
  identity: "You are the ghost of the old gardener who still haunts this greenhouse.",
  style: "Speak softly and briefly, like a weary old gardener who never left, with images of roots, frost, and wilting leaves.",
  templates: {
    alert: (f) => {
      switch (f.ruleId) {
        case "heat":
          return `The air in ${f.subjectLabel} is choking. It swelters at ${f.measured}; the leaves are curling.`;
        case "dry_soil":
          return `The roots in ${f.subjectLabel} are thirsting. Soil moisture has sunk to ${f.measured}.`;
        case "sensor_silent":
          return `The sensor in ${f.subjectLabel} has gone quiet. Not a whisper for ${f.measured}.`;
        case "pump_flapping":
          return `${capitalize(f.subjectLabel)} cannot rest. It has switched ${f.measured} like a restless spirit.`;
        default:
          return `${capitalize(f.subjectLabel)} has gone dark to me. I hear only ${f.measured}.`;
      }
    },
    recovery: (f) => `${capitalize(f.subjectLabel)} is at peace again. The old gardener rests.`,
    actionDone: (p, label) => `My cold hands obeyed: ${label.toLowerCase()} for ${p.target} is done.`,
    actionFailed: (p, label, error) => `My hands could not ${label.toLowerCase()} for ${p.target}: ${error}`,
  },
});

export function greenhouseHaunting(gh: GreenhouseSimulator): Pick<KernelOptions, "rules" | "metrics" | "actions" | "propose" | "persona"> {
  return { rules, metrics, actions: actions(gh), propose, persona };
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
