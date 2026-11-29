/**
 * A simulated greenhouse: three planting beds with temperature, humidity, and soil sensors that send
 * heartbeats, plus one irrigation pump. Time-driven: every read advances the physics by the time
 * elapsed since the previous read.
 */

import type { Frame, Source, Subject } from "@haunted/kernel";

export const BEDS = ["tomatoes", "basil", "orchids"] as const;
export type Bed = (typeof BEDS)[number];

export const INCIDENTS = ["heatwave", "drought", "silence", "flap"] as const;
export type Incident = (typeof INCIDENTS)[number];

interface BedState {
  temp: number;
  humidity: number;
  soil: number;
  online: boolean;
  lastSeenAt: number;
  vent: "open" | "closed";
  heatwave: boolean;
  drought: boolean;
}

const BASE: Record<Bed, { temp: number; humidity: number; soil: number }> = {
  tomatoes: { temp: 24, humidity: 62, soil: 55 },
  basil: { temp: 23, humidity: 58, soil: 48 },
  orchids: { temp: 26, humidity: 74, soil: 40 },
};

export class GreenhouseSimulator implements Source {
  readonly #now: () => number;
  #beds = new Map<Bed, BedState>();
  #pump: "on" | "off" | "locked" = "off";
  #pumpFlapping = false;
  #pumpOffAt = 0;
  #lastRead: number;
  #seed = 7;

  constructor(opts: { now?: () => number } = {}) {
    this.#now = opts.now ?? Date.now;
    this.#lastRead = this.#now();
    this.calm();
  }

  /** Clears every incident and restores the baseline. */
  calm(): void {
    const now = this.#now();
    for (const bed of BEDS) {
      this.#beds.set(bed, { ...BASE[bed], online: true, lastSeenAt: now, vent: "closed", heatwave: false, drought: false });
    }
    this.#pump = "off";
    this.#pumpFlapping = false;
  }

  stage(type: Incident, bed?: string): void {
    if (type === "flap") {
      this.#pumpFlapping = true;
      if (this.#pump === "locked") this.#pump = "off";
      return;
    }
    const b = this.#bed(bed);
    if (type === "heatwave") b.heatwave = true;
    if (type === "drought") b.drought = true;
    if (type === "silence") b.online = false;
  }

  activeIncidents(): string[] {
    const out: string[] = [];
    for (const [name, b] of this.#beds) {
      if (b.heatwave) out.push(`heatwave:${name}`);
      if (b.drought) out.push(`drought:${name}`);
      if (!b.online) out.push(`silence:${name}`);
    }
    if (this.#pumpFlapping) out.push("flap:pump");
    return out;
  }

  // ---- Actions (called only by the kernel's ProposalStore) ----

  async openVent(bed: string): Promise<void> {
    this.#bed(bed).vent = "open";
  }

  async water(bed: string): Promise<void> {
    if (this.#pump === "locked") throw new Error("the pump is locked; unlock it before watering");
    const b = this.#bed(bed);
    b.drought = false;
    b.soil = Math.max(b.soil, 62);
    this.#pump = "on";
    this.#pumpOffAt = this.#now() + 3_000;
  }

  async reboot(bed: string): Promise<void> {
    const b = this.#bed(bed);
    b.online = true;
    b.lastSeenAt = this.#now();
  }

  async lockPump(): Promise<void> {
    this.#pumpFlapping = false;
    this.#pump = "locked";
  }

  // ---- Source ----

  async read(): Promise<Frame> {
    const at = this.#now();
    const dt = Math.max(0, (at - this.#lastRead) / 1000);
    this.#lastRead = at;
    const subjects: Subject[] = [];

    for (const [name, b] of this.#beds) {
      const base = BASE[name];
      const target = (b.heatwave ? base.temp + 13 : base.temp) - (b.vent === "open" ? 6 : 0);
      b.temp += (target - b.temp) * Math.min(1, dt * 0.35) + this.#noise(0.15);
      b.humidity = (b.heatwave ? base.humidity - 25 : base.humidity) + this.#noise(1.5);
      b.soil = Math.max(4, b.soil - dt * (b.drought ? 3 : 0.02));
      if (b.online) b.lastSeenAt = at;
      subjects.push({
        id: name,
        kind: "bed",
        label: `the ${name} bed`,
        state: b.online ? "online" : "offline",
        metrics: { temp: b.temp, humidity: b.humidity, soil: b.soil },
        lastSeenAt: b.lastSeenAt,
      });
    }

    if (this.#pumpFlapping) this.#pump = this.#pump === "on" ? "off" : "on";
    else if (this.#pump === "on" && at >= this.#pumpOffAt) this.#pump = "off";
    subjects.push({ id: "pump", kind: "pump", label: "the irrigation pump", state: this.#pump });

    return { at, subjects };
  }

  /** Vent position is evidence the ghost may use when asked about a bed. */
  async context(subjectId: string): Promise<string[]> {
    const b = this.#beds.get(subjectId as Bed);
    return b ? [`vent of the ${subjectId} bed is ${b.vent}`] : [];
  }

  vent(bed: Bed): "open" | "closed" {
    return this.#beds.get(bed)?.vent ?? "closed";
  }

  #bed(name: string | undefined): BedState {
    const b = this.#beds.get(name as Bed);
    if (b === undefined) throw new Error(`Unknown bed: ${name ?? "(none)"}. Beds: ${BEDS.join(", ")}`);
    return b;
  }

  #noise(amp: number): number {
    this.#seed = (this.#seed * 1664525 + 1013904223) % 2 ** 32;
    return (this.#seed / 2 ** 32 - 0.5) * 2 * amp;
  }
}
