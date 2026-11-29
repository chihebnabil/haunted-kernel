/**
 * A simulated homelab: a host, two filesystems, and a handful of containers. Incidents can be staged
 * from the UI. This file is the only place that knows what a "container" is; the kernel only sees
 * Subjects.
 */

import { formatTime, type Frame, type Source, type Subject } from "@haunted/kernel";

export const INCIDENTS = ["cpu_spike", "memory_leak", "disk_full", "container_crash", "restart_loop"] as const;
export type Incident = (typeof INCIDENTS)[number];

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const ROGUE = "unknown-process-x13";

interface Container {
  name: string;
  state: "running" | "exited" | "restarting" | "stopped";
  baseCpu: number;
  memBytes: number;
  leaking: boolean;
  logs: string[];
}

export class HomelabSimulator implements Source {
  readonly #now: () => number;
  #seed: number;
  #containers = new Map<string, Container>();
  #hostCpuSpike = false;
  #diskFull = false;
  readonly #memTotal = 32 * GiB;

  constructor(opts: { now?: () => number; seed?: number } = {}) {
    this.#now = opts.now ?? Date.now;
    this.#seed = opts.seed ?? 1337;
    this.reset();
  }

  reset(): void {
    this.#hostCpuSpike = false;
    this.#diskFull = false;
    this.#containers = new Map(
      [
        ["plex", 18, 1.2 * GiB],
        ["pihole", 3, 96 * MiB],
        ["nextcloud", 9, 640 * MiB],
        ["homeassistant", 6, 420 * MiB],
        ["jellyfin", 12, 900 * MiB],
      ].map(([name, cpu, mem]) => [
        name as string,
        { name: name as string, state: "running", baseCpu: cpu as number, memBytes: mem as number, leaking: false, logs: [] },
      ]),
    );
    for (const c of this.#containers.values()) this.#log(c, "info", "started");
  }

  containers(): string[] {
    return [...this.#containers.values()].filter((c) => c.name !== ROGUE).map((c) => c.name);
  }

  activeIncidents(): string[] {
    const out: string[] = [];
    if (this.#hostCpuSpike) out.push("cpu_spike");
    if (this.#diskFull) out.push("disk_full");
    for (const c of this.#containers.values()) {
      if (c.leaking) out.push(`memory_leak:${c.name}`);
      if (c.state === "exited") out.push(`container_crash:${c.name}`);
      if (c.state === "restarting") out.push(`restart_loop:${c.name}`);
    }
    return out;
  }

  stage(type: Incident, target?: string): void {
    const c = target ? this.#containers.get(target) : undefined;
    const needsTarget = type === "memory_leak" || type === "container_crash" || type === "restart_loop";
    if (needsTarget && (c === undefined || c.name === ROGUE)) throw new Error(`Unknown container: ${target ?? "(none)"}`);
    switch (type) {
      case "cpu_spike":
        this.#hostCpuSpike = true;
        this.#containers.set(ROGUE, { name: ROGUE, state: "running", baseCpu: 98, memBytes: 256 * MiB, leaking: false, logs: [] });
        this.#log(this.#containers.get(ROGUE)!, "warn", "mining... do not disturb");
        break;
      case "disk_full":
        this.#diskFull = true;
        break;
      case "memory_leak":
        c!.leaking = true;
        this.#log(c!, "warn", "heap usage climbing, cache not released");
        break;
      case "container_crash":
        c!.state = "exited";
        this.#log(c!, "error", "segmentation fault in worker thread");
        this.#log(c!, "error", "unhandled exception: database connection lost");
        this.#log(c!, "error", "process exited with code 139");
        break;
      case "restart_loop":
        c!.state = "restarting";
        this.#log(c!, "error", "startup failed: config file /config/settings.xml is corrupt");
        break;
    }
  }

  // ---- Actions (called only by the kernel's ProposalStore) ----

  async restart(name: string): Promise<void> {
    const c = this.#require(name);
    c.state = "running";
    c.leaking = false;
    c.memBytes = Math.min(c.memBytes, 1.2 * GiB);
    this.#log(c, "info", "restarted by the operator");
  }

  async stop(name: string): Promise<void> {
    const c = this.#require(name);
    if (c.name === ROGUE) {
      this.#hostCpuSpike = false;
    }
    c.state = "stopped";
    c.leaking = false;
    this.#log(c, "info", "stopped by the operator");
  }

  // ---- Source ----

  async read(): Promise<Frame> {
    const at = this.#now();
    const subjects: Subject[] = [];
    let containerMem = 0;
    let containerCpu = 0;

    for (const c of this.#containers.values()) {
      if (c.state === "restarting") this.#log(c, "error", "startup failed: config file /config/settings.xml is corrupt");
      if (c.leaking && c.state === "running") c.memBytes += 3 * GiB;
      const up = c.state === "running";
      const cpu = up ? clamp(c.baseCpu + this.#noise(3), 0, 100) : 0;
      const mem = up ? c.memBytes : 0;
      containerCpu += cpu;
      containerMem += mem;
      // Like `docker stats`, only running containers report usage.
      subjects.push(up ? { id: c.name, kind: "container", state: c.state, metrics: { cpu, mem } } : { id: c.name, kind: "container", state: c.state });
    }

    const hostCpu = this.#hostCpuSpike ? 96 + Math.abs(this.#noise(3)) : clamp(8 + containerCpu / 6 + this.#noise(2), 1, 85);
    const memUsed = Math.min(0.95 * this.#memTotal, 6 * GiB + containerMem);
    subjects.unshift(
      { id: "host", kind: "host", label: "host", metrics: { cpu: hostCpu, memory: (memUsed / this.#memTotal) * 100 } },
      { id: "fs:/", kind: "filesystem", label: "filesystem /", metrics: { used: this.#diskFull ? 97.2 : 41.6 } },
      { id: "fs:/mnt/media", kind: "filesystem", label: "filesystem /mnt/media", metrics: { used: 72.4 } },
    );
    return { at, subjects };
  }

  async context(subjectId: string): Promise<string[]> {
    return this.#containers.get(subjectId)?.logs.slice(-40) ?? [];
  }

  #require(name: string): Container {
    const c = this.#containers.get(name);
    if (c === undefined) throw new Error(`Container not found: ${name}`);
    return c;
  }

  #log(c: Container, level: string, text: string): void {
    c.logs.push(`${formatTime(this.#now())} ${level.toUpperCase()} ${text}`);
    if (c.logs.length > 200) c.logs.shift();
  }

  /** Deterministic noise in [-amp, amp] from a small LCG. */
  #noise(amp: number): number {
    this.#seed = (this.#seed * 1664525 + 1013904223) % 2 ** 32;
    return (this.#seed / 2 ** 32 - 0.5) * 2 * amp;
  }
}

function clamp(x: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, x));
}
