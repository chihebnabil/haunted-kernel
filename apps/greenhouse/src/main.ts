/**
 * Haunted Greenhouse: a terminal UI for the same kernel. The ghost prints alerts and replies as they
 * happen; you answer with commands. Lines can also be piped in for a scripted demo.
 */

import { createInterface } from "node:readline";
import { aiFromEnv, createKernel, createLogger, formatDuration, type ChatTurn, type GhostMessage, type Proposal } from "@haunted/kernel";
import { BEDS, GreenhouseSimulator, INCIDENTS, type Bed, type Incident } from "./greenhouse.js";
import { greenhouseHaunting, LIMITS, metrics } from "./haunting.js";

const env = process.env;
const interactive = Boolean(process.stdin.isTTY);
const color = (Boolean(process.stdout.isTTY) || Boolean(env.FORCE_COLOR)) && env.NO_COLOR === undefined;
const paint = (code: string) => (s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
const c = { ghost: paint("38;5;158"), dim: paint("2"), warn: paint("38;5;214"), crit: paint("38;5;204"), ok: paint("38;5;114"), bold: paint("1") };

// Speech is a web feature; the terminal ghost writes text only.
const ai = aiFromEnv(env, { appName: "Haunted Greenhouse", speech: false });
const logger = createLogger({ level: env.HAUNTED_LOG_LEVEL === "debug" ? "debug" : "error", secrets: ai.secrets });
const gh = new GreenhouseSimulator();
const kernel = createKernel({
  source: gh,
  ...greenhouseHaunting(gh),
  ...(ai.llm ? { llm: ai.llm } : {}),
  pollIntervalMs: Math.max(500, Number(env.HAUNTED_POLL_INTERVAL_MS ?? 2000)),
  logger,
});

const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: interactive });
rl.setPrompt(c.bold("gardener> "));

/** Short numbers for proposals, so you can type `/yes 2` instead of a UUID. */
const shortIds = new Map<string, number>();
const byShort = new Map<number, string>();
const history: ChatTurn[] = [];

function shortId(p: Proposal): number {
  let n = shortIds.get(p.id);
  if (n === undefined) {
    n = shortIds.size + 1;
    shortIds.set(p.id, n);
    byShort.set(n, p.id);
  }
  return n;
}

function print(text: string): void {
  if (interactive) {
    process.stdout.write("\r\x1b[2K");
    console.log(text);
    rl.prompt(true);
  } else {
    console.log(text);
  }
}

const TAG: Record<GhostMessage["kind"], (s: string) => string> = {
  alert: c.crit,
  recovery: c.ok,
  reply: c.ghost,
  action: c.warn,
  verification: c.ok,
};

function printMessage(m: GhostMessage): void {
  const time = new Date(m.at).toISOString().slice(11, 19);
  print(`${c.dim(time)} 👻 ${TAG[m.kind](`[${m.kind}]`)} ${c.ghost(m.text)}`);
  const p = m.proposal;
  if (p && p.status === "pending" && (m.kind === "alert" || m.kind === "reply")) {
    const n = shortId(p);
    print(`         ${c.warn(`↳ proposal #${n}: ${p.action} ${p.target}`)} ${c.dim(`(${p.reason}) /yes ${n} or /no ${n}`)}`);
  }
}

kernel.on((e) => {
  if (e.type === "message" && e.message.kind !== "reply" && e.message.kind !== "action") printMessage(e.message);
});

function status(): void {
  const { frame, alerts } = kernel.state();
  if (!frame) return print(c.dim("No readings yet."));
  const hot = new Map(alerts.filter((a) => a.status === "active").map((a) => [a.subjectId, a.severity]));
  const mark = (id: string) => (hot.get(id) === "critical" ? c.crit("●") : hot.get(id) === "warning" ? c.warn("●") : " ");
  const rows = [["", "bed", "sensor", "temp", "humidity", "soil", "heartbeat", "vent"]];
  for (const s of frame.subjects) {
    if (s.kind !== "bed") continue;
    const m = s.metrics ?? {};
    const silent = frame.at - (s.lastSeenAt ?? frame.at);
    const temp = m.temp ?? 0;
    const soil = m.soil ?? 0;
    rows.push([
      mark(s.id),
      c.bold(s.id),
      s.state === "online" ? c.ok("online") : c.crit(s.state ?? "?"),
      temp > LIMITS.hotC ? c.crit(metrics.temp!.format(temp)) : metrics.temp!.format(temp),
      metrics.humidity!.format(m.humidity ?? 0),
      soil < LIMITS.drySoil ? c.crit(metrics.soil!.format(soil)) : metrics.soil!.format(soil),
      silent > LIMITS.silenceMs ? c.crit(`${formatDuration(silent)} ago`) : c.dim(`${formatDuration(silent)} ago`),
      gh.vent(s.id as Bed) === "open" ? c.ghost("open") : c.dim("closed"),
    ]);
  }
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => stripAnsi(r[i] ?? "").length)));
  const lines = rows.map((r, ri) => r.map((cell, i) => cell + " ".repeat(widths[i]! - stripAnsi(cell).length)).join("  "));
  const pump = frame.subjects.find((s) => s.kind === "pump");
  const active = alerts.filter((a) => a.status === "active").length;
  const waiting = kernel.state().proposals.filter((p) => p.status === "pending").length;
  const headline =
    active === 0
      ? c.ok("● All beds at peace.")
      : `${c.crit(`● ${active === 1 ? "1 haunting" : `${active} hauntings`}`)}${waiting ? c.warn(` · ${waiting} proposal${waiting === 1 ? "" : "s"} waiting (/proposals)`) : ""}`;
  print(
    [
      headline,
      c.dim(lines[0]!),
      ...lines.slice(1),
      `${mark("pump")} ${c.bold("pump")}: ${pump?.state ?? "?"}`,
      c.dim(`staged incidents: ${gh.activeIncidents().join(", ") || "none"}`),
    ].join("\n"),
  );
}

function proposals(): void {
  const pending = kernel.state().proposals.filter((p) => p.status === "pending");
  if (pending.length === 0) return print(c.dim("No proposals wait for you."));
  for (const p of pending) print(`#${shortId(p)} ${p.action} ${p.target}: ${p.reason} ${c.dim(`(expires ${new Date(p.expiresAt).toISOString().slice(11, 19)})`)}`);
}

const HELP = `Commands:
  <question>                 ask the ghost, e.g. "how are the orchids?"
  /status                    show the beds and the pump
  /proposals                 list proposals waiting for you
  /yes <n>  /no <n>          confirm or cancel proposal #n
  /incident <type> [bed]     stage ${INCIDENTS.join(" | ")} (beds: ${BEDS.join(", ")})
  /calm                      clear every incident
  /wait <seconds>            pause (handy in piped scripts)
  /help  /quit`;

async function run(line: string): Promise<boolean> {
  const text = line.trim();
  if (text === "" || text.startsWith("#")) return true;
  if (!interactive) print(c.dim(`gardener> ${text}`));
  const [cmd, ...args] = text.split(/\s+/);

  switch (cmd) {
    case "/quit":
    case "/exit":
      return false;
    case "/help":
      print(HELP);
      return true;
    case "/status":
      status();
      return true;
    case "/proposals":
      proposals();
      return true;
    case "/yes":
    case "/no": {
      const id = byShort.get(Number(args[0]));
      if (id === undefined) return (print(c.warn("No proposal with that number.")), true);
      if (cmd === "/no") {
        const out = kernel.cancel(id);
        print(out.ok ? c.dim(`Proposal #${args[0]} cancelled.`) : c.warn(`Cannot cancel: ${out.reason.replaceAll("_", " ")}.`));
        return true;
      }
      const out = await kernel.confirm(id);
      if (out.ok) printMessage(out.message);
      else print(c.warn(`Cannot confirm: ${out.reason.replaceAll("_", " ")}.`));
      return true;
    }
    case "/incident": {
      const type = args[0] as Incident;
      if (!INCIDENTS.includes(type)) return (print(c.warn(`Unknown incident. Try: ${INCIDENTS.join(", ")}`)), true);
      try {
        gh.stage(type, args[1]);
        print(c.dim(`Staged ${type}${args[1] ? ` on ${args[1]}` : ""}.`));
      } catch (err) {
        print(c.warn(err instanceof Error ? err.message : String(err)));
      }
      return true;
    }
    case "/calm":
      gh.calm();
      print(c.dim("Every incident cleared."));
      return true;
    case "/wait":
      await new Promise((r) => setTimeout(r, Math.min(120, Number(args[0]) || 1) * 1000));
      return true;
    default: {
      if (cmd?.startsWith("/")) return (print(c.warn(`Unknown command ${cmd}. Type /help.`)), true);
      const reply = await kernel.ask(text, history);
      history.push({ role: "user", text }, { role: "ghost", text: reply.text });
      history.splice(0, Math.max(0, history.length - 10));
      printMessage(reply);
      return true;
    }
  }
}

async function shutdown(): Promise<never> {
  kernel.stop();
  await kernel.idle();
  rl.close();
  process.exit(0);
}

print(c.bold("🌿👻 Haunted Greenhouse") + c.dim(`  ·  ${ai.summary.llmModel ? `LLM ${ai.summary.llmModel}` : "template ghost (no API key)"}`));
print(c.dim("The old gardener is watching your beds. Type /help for commands.\n"));
await kernel.tick();
kernel.start();
status();

// Lines run one at a time, in order, even when piped in faster than they finish.
let queue = Promise.resolve(true);
rl.on("line", (line) => {
  queue = queue.then(async (keepGoing) => {
    if (!keepGoing) return false;
    const next = await run(line).catch((err: unknown) => (print(c.crit(String(err))), true));
    if (!next) void shutdown();
    else if (interactive) rl.prompt();
    return next;
  });
});
rl.on("close", () => {
  void queue.then(() => shutdown());
});
if (interactive) rl.prompt();

function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;]*m/g, "");
}
