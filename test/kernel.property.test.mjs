// Property-based tests for the kernel (fast-check + node:test). Each test names the design property
// it covers in .kiro/specs/haunted-kernel/design.md. Run with `npm test`.

import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import {
  allowedQuantities,
  alertLines,
  countWords,
  createKernel,
  evaluate,
  extractQuantities,
  factGuard,
  findingLines,
  flapping,
  formatBytes,
  formatPercent,
  formatUnit,
  initialEngineState,
  limitWords,
  missingHeartbeat,
  ProposalStore,
  stateIs,
  threshold,
} from "../packages/kernel/dist/index.js";
import * as greenhouse from "../apps/greenhouse/dist/haunting.js";
import * as pipeline from "../apps/pipeline/dist/haunting.js";

// FC_RUNS raises the case count for a deeper local run, e.g. FC_RUNS=2000 npm test.
const RUNS = { numRuns: Number(process.env.FC_RUNS ?? 200) };
const specs = { cpu: { label: "cpu", format: formatPercent }, temp: { label: "temperature", format: formatUnit("°C") } };

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

const metricValue = fc.double({ min: -50, max: 150, noNaN: true, noDefaultInfinity: true });
const ids = ["a", "b", "c", "d"];
const states = ["running", "exited", "online", "offline"];

/** A subject whose fields vary; some subjects are missing from some frames. */
const subjectArb = (id) =>
  fc.record(
    {
      id: fc.constant(id),
      kind: fc.constantFrom("x", "y"),
      state: fc.constantFrom(...states),
      metrics: fc.record({ cpu: metricValue, temp: metricValue }, { requiredKeys: [] }),
      lastSeenAgo: fc.integer({ min: 0, max: 30_000 }),
    },
    { requiredKeys: ["id", "kind"] },
  );

/** A sequence of engine inputs with increasing timestamps; about 1 in 10 is a failed read. */
const inputsArb = fc
  .array(
    fc.record({
      gap: fc.integer({ min: 0, max: 5_000 }),
      fail: fc.integer({ min: 0, max: 9 }).map((n) => n === 0),
      subjects: fc.subarray(ids).chain((present) => fc.tuple(...present.map(subjectArb))),
    }),
    { minLength: 1, maxLength: 25 },
  )
  .map((steps) => {
    let at = 1_000_000;
    return steps.map(({ gap, fail, subjects }) => {
      at += gap;
      if (fail) return { ok: false, at, error: "ECONNREFUSED" };
      const frameSubjects = subjects.map(({ lastSeenAgo, ...s }) => (lastSeenAgo === undefined ? s : { ...s, lastSeenAt: at - lastSeenAgo }));
      return { ok: true, frame: { at, subjects: frameSubjects } };
    });
  });

const rules = () => [
  threshold({ id: "hot", metric: "cpu", above: 90, forMs: 4_000 }),
  threshold({ id: "cold", metric: "temp", below: 0 }),
  stateIs({ id: "down", states: ["exited"], after: ["running"] }),
  missingHeartbeat({ id: "silent", maxSilenceMs: 10_000 }),
  flapping({ id: "flap", maxChanges: 3, windowMs: 15_000 }),
];

function deepFreeze(x) {
  if (x && typeof x === "object" && !Object.isFrozen(x)) {
    Object.freeze(x);
    for (const v of Object.values(x)) deepFreeze(v);
  }
  return x;
}

// ---------------------------------------------------------------------------
// Rule engine
// ---------------------------------------------------------------------------

test("P1 evaluate is pure: frozen inputs are never mutated and replays give the same events", () => {
  fc.assert(
    fc.property(inputsArb, (inputs) => {
      deepFreeze(inputs); // Any write to an input throws in strict-mode ES modules.
      const run = () => {
        const r = rules();
        let s = initialEngineState(r);
        const events = [];
        for (const input of inputs) {
          const out = evaluate(s, input, r, specs);
          s = out.state;
          events.push(out.raised.map((f) => f.key), out.resolved.map((f) => f.key));
        }
        return events;
      };
      assert.deepEqual(run(), run());
    }),
    RUNS,
  );
});

test("P2/P5 raised and resolved events always reconstruct the active set, with no duplicates", () => {
  fc.assert(
    fc.property(inputsArb, (inputs) => {
      const r = rules();
      let s = initialEngineState(r);
      const replayed = new Set();
      for (const input of inputs) {
        const out = evaluate(s, input, r, specs);
        for (const f of out.raised) {
          assert.ok(!replayed.has(f.key), `raised ${f.key} while already active`);
          replayed.add(f.key);
        }
        for (const f of out.resolved) {
          assert.ok(replayed.has(f.key), `resolved ${f.key} that was not active`);
          replayed.delete(f.key);
        }
        if (!input.ok) assert.equal(out.resolved.length, 0, "a failed read resolves nothing");
        s = out.state;
        assert.deepEqual([...s.active.keys()].sort(), [...replayed].sort());
      }
    }),
    RUNS,
  );
});

test("P2 a sustained threshold is active exactly when the value stayed above the limit for forMs", () => {
  const sample = fc.record({ gap: fc.integer({ min: 0, max: 3_000 }), cpu: fc.option(fc.double({ min: 80, max: 100, noNaN: true }), { nil: undefined }) });
  fc.assert(
    fc.property(fc.array(sample, { minLength: 1, maxLength: 40 }), fc.integer({ min: 0, max: 8_000 }), (samples, forMs) => {
      const rule = threshold({ id: "hot", metric: "cpu", above: 90, forMs });
      let s = initialEngineState([rule]);
      let at = 0;
      let since; // Reference model: start of the current run of readings above 90.
      for (const { gap, cpu } of samples) {
        at += gap;
        const subject = cpu === undefined ? { id: "a", kind: "x" } : { id: "a", kind: "x", metrics: { cpu } };
        s = evaluate(s, { ok: true, frame: { at, subjects: [subject] } }, [rule], specs).state;
        since = cpu !== undefined && cpu > 90 ? (since ?? at) : undefined;
        const expected = since !== undefined && at - since >= forMs;
        assert.equal(s.active.has("hot:a"), expected, `at ${at}: since=${since} forMs=${forMs}`);
      }
    }),
    RUNS,
  );
});

// ---------------------------------------------------------------------------
// Formatting and the fact guard
// ---------------------------------------------------------------------------

const formatters = {
  percent: formatPercent,
  bytes: (x) => formatBytes(Math.abs(x) * 1e6),
  celsius: formatUnit("°C"),
  seconds: formatUnit(" s", 0),
};
const formattedValue = fc.tuple(fc.constantFrom(...Object.keys(formatters)), fc.double({ min: -1e4, max: 1e4, noNaN: true })).map(([f, x]) => formatters[f](x));

test("P6 every value the formatters produce is read back by the guard as exactly one quantity", () => {
  fc.assert(
    fc.property(formattedValue, fc.constantFrom("", "plex ", "the bed is ", "("), fc.constantFrom("", ".", " now", ")"), (value, before, after) => {
      const qs = extractQuantities(`${before}${value}${after}`);
      assert.equal(qs.length, 1, `${JSON.stringify(value)} gave ${JSON.stringify(qs)}`);
      assert.ok(factGuard(`${before}${value}${after}`, allowedQuantities([value])).ok);
    }),
    RUNS,
  );
});

const filler = fc.constantFrom("the", "spirit", "of", "plex", "burns", "at", "and", "whispers", "x13", "runner-2", "now", ",", ".");

test("P6 a reply built only from evidence values passes; any invented value is reported", () => {
  fc.assert(
    fc.property(
      fc.uniqueArray(formattedValue, { minLength: 1, maxLength: 6 }),
      fc.array(fc.oneof(filler, fc.constant("@")), { minLength: 1, maxLength: 20 }),
      formattedValue,
      (evidence, words, invented) => {
        const allowed = allowedQuantities(evidence.map((v, i) => `fact ${i}: ${v}`));
        let i = 0;
        const reply = words.map((w) => (w === "@" ? evidence[i++ % evidence.length] : w)).join(" ");
        assert.ok(factGuard(reply, allowed).ok, reply);

        const [q] = extractQuantities(invented);
        const inventedIsKnown = q.unit ? allowed.withUnit.has(q.number + q.unit) : allowed.numbers.has(q.number);
        fc.pre(!inventedIsKnown);
        const bad = factGuard(`${reply} ${invented}`, allowed);
        assert.equal(bad.ok, false);
        assert.ok(bad.invalid.includes(q.number + q.unit));
      },
    ),
    RUNS,
  );
});

test("limitWords keeps a prefix of the words and never exceeds the limit", () => {
  fc.assert(
    fc.property(fc.array(fc.oneof(fc.string({ minLength: 1, maxLength: 6 }).map((s) => s.replace(/\s/g, "x")), fc.constantFrom(" ", "  ", "\n")), { maxLength: 60 }), fc.integer({ min: 1, max: 50 }), (parts, max) => {
      const text = parts.join(" ");
      const out = limitWords(text, max);
      const words = (t) => t.match(/\S+/g) ?? [];
      assert.ok(countWords(out) <= max);
      assert.deepEqual(words(out), words(text).slice(0, max));
      if (countWords(text) <= max) assert.equal(out, text);
    }),
    RUNS,
  );
});

// ---------------------------------------------------------------------------
// Proposals (model-based)
// ---------------------------------------------------------------------------

const opArb = fc.oneof(
  fc.record({ op: fc.constant("create"), target: fc.constantFrom("a", "b") }),
  fc.record({ op: fc.constantFrom("confirm", "cancel"), pick: fc.nat() }),
  // Waits that land exactly on, just before, and just after the 1000 ms TTL are the interesting ones.
  fc.record({ op: fc.constant("wait"), ms: fc.oneof(fc.integer({ min: 0, max: 700 }), fc.constantFrom(1, 499, 500, 999, 1_000, 1_001)) }),
  fc.record({ op: fc.constant("confirmTwice"), pick: fc.nat() }),
  // Jump to a proposal's expiry time (or 1 ms either side) and confirm it there.
  fc.record({ op: fc.constant("confirmAtEdge"), pick: fc.nat(), delta: fc.constantFrom(-1, 0, 1) }),
);

test("P8/P9 every proposal runs at most once, only if confirmed while pending and unexpired", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(opArb, { maxLength: 40 }), async (ops) => {
      let t = 0;
      const runs = [];
      const store = new ProposalStore({
        actions: { act: { label: "Act", description: "act", run: async (target) => void runs.push(target) } },
        clock: { now: () => t },
        ttlMs: 1_000,
      });
      const ids = [];
      const model = new Map(); // id -> { status, createdAt, runs }
      const confirmOne = async (id) => {
        const m = model.get(id);
        const expected = m.status === "pending" && t - m.createdAt <= 1_000;
        const out = await store.confirm(id);
        assert.equal(out.kind === "executed", expected, `confirm ${id} at ${t}`);
        if (expected) { m.status = "confirmed"; m.runs++; }
        else if (m.status === "pending") m.status = "expired";
      };
      for (const o of ops) {
        if (o.op === "create") {
          const p = store.create({ action: "act", target: o.target, reason: "r", source: "chat" });
          ids.push(p.id);
          model.set(p.id, { status: "pending", createdAt: t, runs: 0 });
        } else if (o.op === "wait") {
          t += o.ms;
        } else if (ids.length > 0) {
          const id = ids[o.pick % ids.length];
          if (o.op === "confirmAtEdge") {
            t = Math.max(t, model.get(id).createdAt + 1_000 + o.delta);
            await confirmOne(id);
          } else if (o.op === "confirm") await confirmOne(id);
          else if (o.op === "confirmTwice") {
            // Two confirms racing: at most one may run.
            const m = model.get(id);
            const before = m.runs;
            const expected = m.status === "pending" && t - m.createdAt <= 1_000;
            const outs = await Promise.all([store.confirm(id), store.confirm(id)]);
            assert.equal(outs.filter((x) => x.kind === "executed").length, expected ? 1 : 0);
            if (expected) { m.status = "confirmed"; m.runs = before + 1; }
            else if (m.status === "pending") m.status = "expired";
          } else {
            const m = model.get(id);
            const out = store.cancel(id);
            assert.equal(out.ok, m.status === "pending");
            if (out.ok) m.status = "cancelled";
          }
        }
        for (const [id, m] of model) {
          assert.ok(m.runs <= 1);
          assert.equal(store.get(id).status, m.status, `status of ${id}`);
        }
      }
      assert.equal(runs.length, [...model.values()].reduce((n, m) => n + m.runs, 0));
    }),
    RUNS,
  );
});

// ---------------------------------------------------------------------------
// End to end: whatever the LLM says, invented numbers never reach the user
// ---------------------------------------------------------------------------

const llmJunk = fc.oneof(
  fc.string(),
  fc.array(fc.oneof(filler, formattedValue, fc.integer({ min: -999, max: 999 }).map(String)), { maxLength: 30 }).map((w) => w.join(" ")),
  fc.record({ reply: fc.array(fc.oneof(filler, formattedValue), { maxLength: 20 }).map((w) => w.join(" ")), proposal: fc.constant(null) }).map((o) => JSON.stringify(o)),
);

test("P10 every reply the kernel emits passes the fact guard, for any LLM output", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.record({ id: fc.constantFrom(...ids), cpu: fc.double({ min: 0, max: 100, noNaN: true }), state: fc.constantFrom(...states) }), { maxLength: 4 }),
      fc.array(llmJunk, { minLength: 2, maxLength: 2 }),
      fc.constantFrom("how is a?", "what haunts the machine?", "is b okay?", "status"),
      fc.array(fc.constantFrom("ERROR disk 81.5% full", "WARN retry 3 of 5", "INFO ok"), { maxLength: 4 }),
      async (subjects, replies, question, context) => {
        const unique = [...new Map(subjects.map((s) => [s.id, s])).values()];
        const frame = { at: 5_000, subjects: unique.map((s) => ({ id: s.id, kind: "x", state: s.state, metrics: { cpu: s.cpu } })) };
        const queue = [...replies];
        const k = createKernel({
          source: { read: async () => frame, context: async () => context },
          rules: [threshold({ id: "hot", metric: "cpu", above: 90 })],
          metrics: specs,
          llm: { complete: async () => queue.shift() ?? "" },
        });
        await k.tick();
        await k.idle();
        const m = await k.ask(question);
        const st = k.state();
        const evidence = [...st.facts, ...alertLines(st.alerts), question, ...context];
        const guard = factGuard(m.text, allowedQuantities(evidence));
        assert.ok(guard.ok, `invented ${JSON.stringify(guard.invalid)} in ${JSON.stringify(m.text)}`);
        assert.ok(countWords(m.text) <= 120);
      },
    ),
    RUNS,
  );
});

// ---------------------------------------------------------------------------
// Both apps: persona templates always quote the evidence
// ---------------------------------------------------------------------------

for (const [name, app] of [["greenhouse", greenhouse], ["pipeline", pipeline]]) {
  test(`P7 ${name}: every alert template quotes its subject and value, stays within 40 words, and passes the guard`, () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...app.rules.map((r) => r.id), "source_unavailable"),
        fc.constantFrom("tomatoes", "the basil bed", "payments-api", "runner-2", "the job queue"),
        formattedValue,
        fc.constantFrom("critical", "warning"),
        (ruleId, label, measured, severity) => {
          const f = { key: `${ruleId}:x`, ruleId, subjectId: "x", subjectLabel: label, severity, measured, summary: "s", evidence: [{ label: "value", value: measured }], detectedAt: 0 };
          const text = app.persona.templates.alert(f);
          assert.ok(text.includes(measured), `${ruleId}: ${text}`);
          assert.ok(text.includes(label) || text.toLowerCase().includes(label.toLowerCase()), `${ruleId} lost the subject: ${text}`);
          assert.ok(countWords(text) <= 40, `${ruleId}: ${countWords(text)} words`);
          assert.ok(factGuard(text, allowedQuantities(findingLines(f))).ok, `${ruleId}: ${text}`);
        },
      ),
      RUNS,
    );
  });
}
