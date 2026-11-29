// Fast safety checks for the kernel's correctness properties (see .kiro/specs/haunted-kernel/design.md).
// No test framework: plain node:assert against the built kernel. Run with `npm run check`.

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import {
  acceptAlertText,
  allowedQuantities,
  createKernel,
  evaluate,
  factGuard,
  flapping,
  formatPercent,
  initialEngineState,
  missingHeartbeat,
  ProposalStore,
  stateIs,
  threshold,
} from "../packages/kernel/dist/index.js";

let passed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.error(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
}

const specs = { cpu: { label: "cpu", format: formatPercent } };
const frame = (at, subjects) => ({ at, subjects });
const actions = (log = []) => ({
  restart: { label: "Restart", description: "restart", appliesTo: (s) => s.kind === "container", run: async (id) => void log.push(id) },
});
const fakeLlm = (replies) => ({ calls: 0, async complete() { this.calls++; return replies.shift() ?? "{}"; } });

console.log("kernel properties");

await check("P1 rules are pure: evaluate never mutates its inputs", () => {
  const rules = [threshold({ id: "hot", metric: "cpu", above: 90, forMs: 1000 })];
  const s0 = initialEngineState(rules);
  const input = { ok: true, frame: frame(0, [{ id: "a", kind: "x", metrics: { cpu: 95 } }]) };
  const before = JSON.stringify(input);
  const r1 = evaluate(s0, input, rules, specs);
  assert.equal(JSON.stringify(input), before);
  assert.equal(s0.active.size, 0);
  assert.deepEqual(evaluate(s0, input, rules, specs).raised, r1.raised);
});

await check("P2 sustained threshold raises once, after forMs, and resolves when it clears", () => {
  const rules = [threshold({ id: "hot", metric: "cpu", above: 90, forMs: 10_000 })];
  let s = initialEngineState(rules);
  const step = (at, cpu) => {
    const r = evaluate(s, { ok: true, frame: frame(at, [{ id: "a", kind: "x", metrics: { cpu } }]) }, rules, specs);
    s = r.state;
    return r;
  };
  assert.equal(step(0, 95).raised.length, 0);
  assert.equal(step(9_999, 95).raised.length, 0);
  assert.equal(step(10_000, 95).raised.length, 1);
  assert.equal(step(15_000, 97).raised.length, 0, "no duplicate while active");
  assert.equal(step(16_000, 10).resolved.length, 1);
});

await check("P3 stateIs with `after` ignores subjects that were never in the prior state", () => {
  const rules = [stateIs({ id: "down", states: ["exited"], after: ["running"] })];
  let s = initialEngineState(rules);
  let r = evaluate(s, { ok: true, frame: frame(0, [{ id: "a", kind: "c", state: "exited" }]) }, rules, specs);
  assert.equal(r.raised.length, 0);
  s = evaluate(r.state, { ok: true, frame: frame(1, [{ id: "a", kind: "c", state: "running" }]) }, rules, specs).state;
  r = evaluate(s, { ok: true, frame: frame(2, [{ id: "a", kind: "c", state: "exited" }]) }, rules, specs);
  assert.equal(r.raised.length, 1);
});

await check("P4 heartbeat and flapping rules fire on their limits", () => {
  const hb = [missingHeartbeat({ id: "silent", maxSilenceMs: 10_000 })];
  const r = evaluate(initialEngineState(hb), { ok: true, frame: frame(20_000, [{ id: "s", kind: "k", lastSeenAt: 5_000 }]) }, hb, specs);
  assert.equal(r.raised[0]?.measured, "15 s");
  const fl = [flapping({ id: "flap", maxChanges: 3, windowMs: 60_000 })];
  let s = initialEngineState(fl);
  let raised = 0;
  for (const [i, st] of ["on", "off", "on", "off"].entries()) {
    const out = evaluate(s, { ok: true, frame: frame(i * 1000, [{ id: "p", kind: "k", state: st }]) }, fl, specs);
    s = out.state;
    raised += out.raised.length;
  }
  assert.equal(raised, 1);
});

await check("P5 a failed read raises source_unavailable once and keeps other alerts", () => {
  const rules = [threshold({ id: "hot", metric: "cpu", above: 90 })];
  let s = evaluate(initialEngineState(rules), { ok: true, frame: frame(0, [{ id: "a", kind: "x", metrics: { cpu: 99 } }]) }, rules, specs).state;
  const r1 = evaluate(s, { ok: false, at: 1, error: "ECONNREFUSED" }, rules, specs);
  assert.equal(r1.raised[0]?.ruleId, "source_unavailable");
  assert.equal(r1.state.active.size, 2);
  assert.equal(evaluate(r1.state, { ok: false, at: 2, error: "ECONNREFUSED" }, rules, specs).raised.length, 0);
});

await check("P6 fact guard rejects numbers that are not in the evidence", () => {
  const allowed = allowedQuantities(["container plex: running, cpu 97.3%, memory 512.0 MiB"]);
  assert.equal(factGuard("plex burns at 97.3%", allowed).ok, true);
  assert.equal(factGuard("plex holds 512.0MiB", allowed).ok, true);
  assert.equal(factGuard("plex burns at 97%", allowed).ok, false);
  assert.equal(factGuard("plex burns at 99.1%", allowed).ok, false);
  assert.equal(factGuard("unknown-process-x13 wakes", allowed).ok, true, "digits inside names are not quantities");
});

await check("P7 alert text must quote subject and measured value and stay within 40 words", () => {
  const f = { key: "k", ruleId: "hot", subjectId: "plex", subjectLabel: "plex", severity: "warning", measured: "97.3%", summary: "", evidence: [{ label: "cpu", value: "97.3%" }], detectedAt: 0 };
  assert.equal(acceptAlertText("plex burns at 97.3%.", f), true);
  assert.equal(acceptAlertText("it burns at 97.3%.", f), false);
  assert.equal(acceptAlertText("plex burns hot.", f), false);
  assert.equal(acceptAlertText("plex burns at 97.3% and 12 more.", f), false);
  assert.equal(acceptAlertText(`plex 97.3% ${"boo ".repeat(40)}`, f), false);
});

await check("P8 a proposal runs at most once, even with concurrent confirms", async () => {
  const log = [];
  let t = 0;
  const store = new ProposalStore({ actions: actions(log), clock: { now: () => t } });
  const p = store.create({ action: "restart", target: "plex", reason: "r", source: "alert" });
  const [a, b] = await Promise.all([store.confirm(p.id), store.confirm(p.id)]);
  assert.deepEqual([a.kind, b.kind].sort(), ["executed", "rejected"]);
  assert.deepEqual(log, ["plex"]);
});

await check("P9 proposals expire after the TTL (inclusive boundary)", async () => {
  let t = 0;
  const store = new ProposalStore({ actions: actions(), clock: { now: () => t }, ttlMs: 1000 });
  const p = store.create({ action: "restart", target: "a", reason: "r", source: "chat" });
  const q = store.create({ action: "restart", target: "b", reason: "r", source: "chat" });
  t = 1000;
  assert.equal((await store.confirm(q.id)).kind, "executed");
  t = 1001;
  const late = await store.confirm(p.id);
  assert.equal(late.kind, "rejected");
  assert.equal(late.reason, "expired");
});

await check("P10 the LLM cannot act: invented numbers fall back to templates, bad proposals are dropped", async () => {
  const log = [];
  const source = { read: async () => frame(0, [{ id: "plex", kind: "container", state: "running", metrics: { cpu: 97.3 } }]) };
  const llm = fakeLlm([
    '{"reply":"plex at 99%","proposal":{"action":"restart","target":"plex","reason":"x"}}',
    '{"reply":"plex at 42%","proposal":null}',
    '{"reply":"plex is fine","proposal":{"action":"rm -rf","target":"plex","reason":"x"}}',
    '{"reply":"plex is fine","proposal":{"action":"restart","target":"ghost-db","reason":"x"}}',
  ]);
  const k = createKernel({ source, rules: [], metrics: specs, actions: actions(log), llm });
  const m1 = await k.ask("how is plex?");
  assert.equal(llm.calls, 2, "one retry after the guard fails");
  assert.ok(!/99%|42%/.test(m1.text), "invented numbers never reach the user");
  assert.ok(m1.text.includes("97.3%"));
  assert.equal((await k.ask("plex?")).proposal, undefined, "unknown action dropped");
  assert.equal((await k.ask("plex?")).proposal, undefined, "unknown target dropped");
  assert.deepEqual(log, [], "nothing ran without confirm");
});

await check("P11 speech only voices kernel-written messages", async () => {
  const spoken = [];
  const speech = { synthesize: async (text) => (spoken.push(text), { audio: new Uint8Array([1]), mimeType: "audio/wav" }) };
  const source = { read: async () => frame(0, []) };
  const k = createKernel({ source, rules: [], speech });
  assert.equal(await k.speak("not-a-real-id"), undefined);
  const m = await k.ask("anything?");
  assert.ok(await k.speak(m.id));
  await k.speak(m.id);
  assert.deepEqual(spoken, [m.text], "cached after the first clip");
});

console.log("architecture");

await check("A1 the kernel stays domain-agnostic", () => {
  const dir = new URL("../packages/kernel/src/", import.meta.url);
  const banned = /\b(docker|dockerode|container|plex|greenhouse|sensor|pump|basil|orchid|pipeline|runner|commit)s?\b/i;
  for (const file of readdirSync(dir)) {
    const lines = readFileSync(new URL(file, dir), "utf8").split("\n");
    lines.forEach((line, i) => {
      if (/^\s*(\/\/|\*|\/\*\*)/.test(line)) return; // examples in comments are fine
      assert.ok(!banned.test(line), `${file}:${i + 1} mentions a domain word: ${line.trim()}`);
    });
  }
});

await check("A2 action handlers are only called from ProposalStore.confirm", () => {
  const dir = new URL("../packages/kernel/src/", import.meta.url);
  for (const file of readdirSync(dir)) {
    const text = readFileSync(new URL(file, dir), "utf8");
    const calls = text.match(/\.run\(/g)?.length ?? 0;
    if (file === "proposals.ts") assert.equal(calls, 1, "exactly one call site, inside confirm");
    else assert.equal(calls, 0, `${file} calls an action handler`);
  }
});

console.log(`\n${passed} checks passed${process.exitCode ? ", some FAILED" : ""}.`);
