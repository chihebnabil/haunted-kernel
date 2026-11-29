# 👻 Haunted Kernel

A small, domain-agnostic core for "haunted" monitors: it watches a stream of frames, runs pure rules, raises alerts with evidence, lets an LLM speak only numbers that exist in that evidence, and runs actions only after a human confirms them.

This repository ships the kernel plus two apps in unrelated domains, each with a different kind of UI:

| App | Domain | UI | Rules used |
|---|---|---|---|
| [`apps/pipeline`](apps/pipeline) | CI/CD pipelines, runners, a job queue | Web séance board (SSE, voice) | `threshold` (fail streak, flaky runs, sustained queue wait), `missingHeartbeat` (runners), a custom build-time regression rule |
| [`apps/greenhouse`](apps/greenhouse) | Planting beds, sensors, a pump | Terminal (readline, scriptable) | `threshold` (heat for 10 s, dry soil), `missingHeartbeat`, `flapping` |

**▶ [Watch the demo](docs/demo.webm)** (1 min 45 s, webm): both apps running live and the shared kernel, with captions.

[![Deploy the Pipeline demo to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/chihebnabil/haunted-kernel)

![Haunted Pipeline: payments-api broken by a commit and web-app flaky, each with evidence and a proposed ritual](docs/pipeline.png)

![Haunted Greenhouse terminal session: alerts, proposals, confirmations, and recovery checks](docs/greenhouse.png)

Everything except Node.js is optional. With no API key the ghost speaks deterministic templates built from the facts, so both apps run offline.

**Runtime dependencies: none.** The kernel and both apps use only Node's standard library (`node:http`, `node:readline`, `fetch`). The dev dependencies are TypeScript and fast-check.

**Origin.** The rule engine, fact guard, confirm-only proposals, and ghost persona generalize ideas first built for [Haunted Homelab](https://github.com/chihebnabil/haunted-homelab), a separate Kiroween 2026 project. This repository rewrites them as a domain-agnostic package, adds new built-in rules (`missingHeartbeat`, `flapping`, unit-aware thresholds), and proves them with two new apps.

## Quick start

Requires Node.js 22 or later.

```bash
npm install

# Web pipeline board on http://127.0.0.1:3000
npm run pipeline

# Terminal greenhouse (interactive)
npm run greenhouse

# Terminal greenhouse, scripted demo
npm run build && node apps/greenhouse/dist/main.js < apps/greenhouse/demo.txt

# Build everything, run the design checks and the fast-check property tests
npm run check
```

To give the ghost a real LLM (and, in the web app, a real voice), set an [OpenRouter](https://openrouter.ai/keys) key first:

```bash
export HAUNTED_OPENROUTER_API_KEY=sk-or-v1-...
```

## How it works

```mermaid
flowchart LR
  Src[Source<br/>adapter] -- frames --> Eng[Rule engine<br/>pure]
  Eng -- findings + evidence --> Alerts
  Alerts --> Ghost
  Ask[ask question] --> Ghost
  Ghost -- prompt --> LLM[(LLM, optional)]
  LLM -- reply --> Guard[Fact guard]
  Guard -- passes --> Out[Ghost message]
  Guard -- fails twice --> Tpl[Template] --> Out
  Alerts -- proposal policy --> Store[ProposalStore]
  Ghost -- validated proposal --> Store
  Store -- confirm only --> Act[Action handler] --> Src
  Out --> UI[UI: web, terminal, ...]
```

- **Frames and subjects.** An adapter turns its world into `Frame { at, subjects[] }`. A subject has an `id`, a `kind`, optional `state`, numeric `metrics`, and `lastSeenAt` for heartbeats. The kernel does not know what a pipeline or a sensor is.
- **Pure rules.** `evaluate(state, input, rules)` returns the next state plus raised and resolved findings. Rules keep their own memory (for example "above the limit since") inside the engine state, take time from the frame, and never mutate input. A failed read raises `source_unavailable`.
- **Evidence.** Every finding carries a formatted `measured` value and a list of `{ label, value }` evidence. Metrics are formatted once, through `MetricSpecs`, so the UI, the LLM prompt, and the fact guard all see identical strings.
- **Fact guard.** Every number in an LLM reply must appear in the facts, the evidence, the context lines, or the user's question, with the same unit. `97.3%` passes when the facts say `97.3%`; `97%` does not. On failure the ghost asks the LLM to rewrite once, then falls back to a template.
- **Alert text.** LLM alert text must quote the subject label and the measured value verbatim, stay at 40 words or fewer, and pass the fact guard. Otherwise the persona template is used.
- **Confirm-only actions.** Action handlers live only inside `ProposalStore`. Proposals come from the adapter's policy (on alerts) or from the LLM (validated against the action registry and the current subjects). They expire after 5 minutes, and each runs at most once: the status flips to `confirmed` before the handler starts.
- **Recovery check.** If an action declares `expect(subject)`, the kernel re-reads the source after it runs and reports whether the subject settled (two consecutive matching reads, 20 s limit).
- **Voice by message id.** Everything the ghost says is stored by id. `speak(id)` only voices kernel-written text, and caches the audio.

## Kernel API

```ts
import { createKernel, threshold, stateIs, missingHeartbeat, flapping, formatPercent, aiFromEnv } from "@haunted/kernel";

const ai = aiFromEnv(process.env, { appName: "My Haunt" }); // optional OpenRouter LLM + speech

const kernel = createKernel({
  source,                                   // { read(): Promise<Frame>, context?(id): Promise<string[]> }
  metrics: { cpu: { label: "cpu", format: formatPercent } },
  rules: [
    threshold({ id: "hot", metric: "cpu", above: 90, forMs: 30_000 }),
    stateIs({ id: "down", states: ["exited"], after: ["running"] }),
    missingHeartbeat({ id: "silent", maxSilenceMs: 10_000 }),
    flapping({ id: "flappy", maxChanges: 4, windowMs: 30_000 }),
  ],
  actions: {
    restart: {
      label: "Restart",
      description: "restart a service (target: service id)",
      run: (id) => myApi.restart(id),           // only reachable through confirm
      expect: (s) => s?.state === "running",    // optional recovery check
    },
  },
  propose: (finding) => (finding.ruleId === "down" ? { action: "restart", reason: "Bring it back." } : null),
  persona,                                  // optional: definePersona({ identity, style, templates })
  ...(ai.llm ? { llm: ai.llm } : {}),
  ...(ai.speech ? { speech: ai.speech } : {}),
});

kernel.on((event) => { /* frame | alert.raised | alert.resolved | proposal.updated | message */ });
kernel.start();                               // polls; or call kernel.ingest(frame) for push sources

await kernel.ask("Why is payments-api failing?"); // GhostMessage, maybe with a proposal
await kernel.confirm(proposalId);             // the only way an action runs
kernel.cancel(proposalId);
await kernel.speak(messageId);                // audio for kernel-written text only
kernel.state();                               // frame, facts, alerts, proposals, messages, rules
```

A rule is any object with `id`, `description`, `severity`, `initialMemory()`, and a pure `evaluate(frame, memory, ctx)`. See `buildRegression` in [`apps/pipeline/src/haunting.ts`](apps/pipeline/src/haunting.ts) for a custom rule that learns each pipeline's own baseline build time.

## Build a third app

1. Write a `Source` that returns a `Frame` (poll an API, read a file, or push frames with `kernel.ingest`).
2. Describe your metrics with `MetricSpecs`, using the formatters in `@haunted/kernel` (`formatPercent`, `formatBytes`, `formatUnit`, `formatDuration`).
3. Pick built-in rules or write your own.
4. Register actions and a proposal policy.
5. Optionally write a persona with templates for each rule.
6. Put any UI on top of `kernel.on`, `ask`, `confirm`, and `cancel`.

The greenhouse app is about 450 lines including its simulator and terminal UI.

## Configuration

Both apps read the same AI settings through `aiFromEnv`:

| Variable | Default |
|---|---|
| `HAUNTED_OPENROUTER_API_KEY` | none: template-only ghost |
| `HAUNTED_OPENROUTER_BASE_URL` | `https://openrouter.ai/api/v1` |
| `HAUNTED_LLM_MODEL` | `openai/gpt-4o-mini` |
| `HAUNTED_TTS_MODEL` | `google/gemini-3.8-flash-tts` (web app only) |
| `HAUNTED_TTS_VOICE` | `Enceladus` |
| `HAUNTED_TTS_FORMAT` | `wav`. Gemini TTS returns only `wav` or `pcm`; set `mp3` for models that support it. |
| `HAUNTED_TTS_INSTRUCTIONS` | a slow, eerie whisper |
| `HAUNTED_DAILY_LLM_CALLS` | `600` |
| `HAUNTED_POLL_INTERVAL_MS` | `1000` (pipeline), `2000` (greenhouse) |
| `HAUNTED_LOG_LEVEL` | `info` (pipeline), `error` (greenhouse); `debug` for more |

Speech models and their voice names change over time. The current list, with each model's voices and formats, is at <https://openrouter.ai/api/v1/audio/speech/models>. When you change `HAUNTED_TTS_MODEL`, pick a voice and format from that list.

Pipeline only: `HAUNTED_HOST` (default `127.0.0.1`), `HAUNTED_PORT` or `PORT` (default `3000`), `HAUNTED_ALLOWED_ORIGINS` (comma-separated extra browser origins), `HAUNTED_SIM_SEED`.

## The apps

### Haunted Pipeline (web)

The ghost of a release engineer haunts a simulated CI/CD system: four pipelines (`web-app`, `payments-api`, `mobile`, `infra`) that run build → test → deploy on every push, three runners that send heartbeats, and a job queue.

- **The pipelines:** each lane shows its live stages as candles, the last 10 runs as tombstones (green passed, amber passed only on retry, red failed), pass rate, and build time.
- **Active curses:** each alert shows its evidence and a proposed ritual with Confirm, Dismiss, and an expiry countdown.
- **Séance:** chat with the ghost. It quotes failing tests from the pipeline's log.
- **Cast a curse:** bad commit, flaky test, runner dies, push storm, slow build.
- **Voice:** "Begin the séance" turns it on. It uses OpenRouter speech when a key is set, otherwise the browser's voice.

| Curse | Rule that fires | Proposed ritual | Recovery check |
|---|---|---|---|
| Bad commit | `pipeline_broken`: 2 failed runs in a row (the automatic retry fails too) | revert | pipeline passes |
| Flaky test | `flaky_tests`: a run passed only on its retry | quarantine the test | no flaky runs left |
| Runner dies | `runner_silent`: no heartbeat for 15 s | restart the runner | runner online |
| Push storm | `queue_backlog`: queue wait above 60 s for 6 s | add 3 runners | wait back under 60 s |
| Slow build | `slow_build` (custom): build 2.5× slower than that pipeline's own baseline | rebuild the cache | none |

Demo: cast **Bad commit** on `payments-api`, ask "Why is payments-api failing?", click **Confirm** on the revert, and watch the re-run and the follow-up check.

The server binds to `127.0.0.1` and has no login. POST and DELETE requests must come from the server's own origin or `HAUNTED_ALLOWED_ORIGINS`. Chat and speech are rate-limited per client. Actions only touch the simulator.

### Haunted Greenhouse (terminal)

The ghost of an old gardener watches three beds (tomatoes, basil, orchids) and the irrigation pump.

```text
how are the orchids?          ask the ghost
/status                       beds and pump
/incident heatwave tomatoes   also: drought <bed>, silence <bed>, flap
/yes 1   /no 1                confirm or cancel proposal #1
/calm   /help   /quit
```

Lines can be piped in, and `/wait <seconds>` pauses a script. See [`apps/greenhouse/demo.txt`](apps/greenhouse/demo.txt).

## Deploy the Pipeline demo

**Render (free):** click the button above, or create a Blueprint from this repository. [`render.yaml`](render.yaml) builds with `npm ci && npm run build` and starts the Pipeline server; Render's `PORT`, `RENDER`, and `RENDER_EXTERNAL_URL` are picked up automatically, so it listens on `0.0.0.0` and accepts browser requests from its own URL. Adding `HAUNTED_OPENROUTER_API_KEY` is optional. Without it, the public demo runs in template mode and costs nothing.

**Docker:**

```bash
docker build -t haunted-kernel .
docker run --rm -p 3000:3000 haunted-kernel                                  # Pipeline on http://localhost:3000
docker run --rm -it haunted-kernel node apps/greenhouse/dist/main.js        # Greenhouse in your terminal
```

The public demo has no login. Anyone with the URL can chat and stage incidents, but actions only touch the simulator, chat and speech are rate-limited per visitor, and `HAUNTED_DAILY_LLM_CALLS` caps AI spend. Also set a credit limit on the OpenRouter key if you add one.

## Built with Kiro

Everything Kiro used lives in [`.kiro/`](.kiro):

- **Spec:** [`.kiro/specs/haunted-kernel`](.kiro/specs/haunted-kernel)
  - [`requirements.md`](.kiro/specs/haunted-kernel/requirements.md): 8 requirements written as EARS acceptance criteria.
  - [`design.md`](.kiro/specs/haunted-kernel/design.md): architecture, design decisions, and 13 numbered correctness properties.
  - [`tasks.md`](.kiro/specs/haunted-kernel/tasks.md): tasks in waves, each tied to requirement numbers.
- **Design checks:** [`scripts/check.mjs`](scripts/check.mjs) has an example-based check for every property in the design (P1–P11) plus two architecture checks (A1, A2: no domain words in the kernel, one call site for action handlers).
- **Property-based tests:** [`test/kernel.property.test.mjs`](test/kernel.property.test.mjs) uses fast-check with Node's test runner, 200 random cases per property (`FC_RUNS=2000 npm test` for a deeper run):
  - rule purity and replay determinism on deep-frozen random frame sequences;
  - raised/resolved events always rebuild the active set;
  - a sustained threshold checked against a reference model;
  - formatter output always read back by the fact guard as one quantity, and invented values always reported;
  - a model-based proposal test with racing confirms and exact TTL edges;
  - for any LLM output, the reply the user sees passes the fact guard;
  - for both apps, every alert template quotes its evidence.
- **What the property tests found:** three template messages spoke numbers that were not in the evidence, even though templates are the "safe" fallback: "All 0 watched spirits rest", "2 hauntings stir", and "1 of the last 10 runs". Two app alert templates also dropped the subject's name. All of them are fixed. Deliberately broken kernels (a threshold off by one, a second LLM attempt skipping the guard, a repeated `source_unavailable`, an exclusive TTL boundary) each fail a property.
- **Hooks:**
  - [`check-after-task`](.kiro/hooks/check-after-task.json) runs `npm run check` when a spec task completes.
  - [`typecheck-on-save`](.kiro/hooks/typecheck-on-save.json) type-checks on every TypeScript save.
  - [`kernel-domain-guard`](.kiro/hooks/kernel-domain-guard.json) flags domain words (container, sensor, pipeline, runner, …) that leak into the kernel.
- **Steering:** [`.kiro/steering/kernel.md`](.kiro/steering/kernel.md) holds the rules that must not break: confirm-only actions, fact-guarded speech, speech by id, and no runtime dependencies.

## Repository layout

```text
packages/kernel/src/
  types.ts      Subject, Frame, Finding, Alert, Proposal, GhostMessage
  rules.ts      pure engine + threshold, stateIs, missingHeartbeat, flapping
  facts.ts      fact sheet and fact guard
  proposals.ts  pure proposal transitions + ProposalStore (sole owner of action handlers)
  ghost.ts      alert text and chat replies, with guard, retry, and template fallback
  persona.ts    default voice and templates
  llm.ts        provider interfaces, timeouts, daily budget, OpenRouter over fetch
  env.ts        aiFromEnv: shared OpenRouter setup
  messages.ts   message store for speech by id
  kernel.ts     createKernel: polling, alert queues, chat, confirm, recovery checks
apps/pipeline/   CI simulator, haunting config, node:http server, static web UI
apps/greenhouse/ simulator, haunting config, terminal UI, demo script
scripts/check.mjs  design and architecture checks for the kernel
test/            fast-check property tests
.kiro/           spec, hooks, and steering
docs/            demo video and screenshots
```

## License

[MIT](LICENSE)
