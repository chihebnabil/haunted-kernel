# 👻 Haunted Kernel

A small, domain-agnostic core for "haunted" monitors: it watches a stream of frames, runs pure rules, raises alerts with evidence, lets an LLM speak only numbers that exist in that evidence, and runs actions only after a human confirms them.

The kernel was extracted from [Haunted Homelab](https://github.com/chihebnabil/haunted-homelab). This repository ships the kernel plus two apps built on it:

| App | Domain | UI | Rules used |
|---|---|---|---|
| [`apps/homelab`](apps/homelab) | Host, disks, containers | Web dashboard (SSE, voice) | `threshold` (sustained CPU, memory, disk), `stateIs` (exited after running, restarting), a custom "new hot container" rule |
| [`apps/greenhouse`](apps/greenhouse) | Planting beds, sensors, a pump | Terminal (readline, scriptable) | `threshold` (heat for 10 s, dry soil), `missingHeartbeat`, `flapping` |

**▶ [Watch the 75-second demo](docs/demo.webm)** (webm, 13 MB): both apps and the shared kernel, with captions.

[![Deploy the Homelab demo to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/chihebnabil/haunted-kernel)

![Haunted Homelab: a crashed container and a full disk, with evidence, a proposed fix, and the ghost's log summary](docs/homelab.png)

![Haunted Greenhouse terminal session: alerts, proposals, confirmations, and recovery checks](docs/greenhouse.png)

Everything except Node.js is optional. With no API key the ghost speaks deterministic templates built from the facts, so both apps run offline.

**Runtime dependencies: none.** The kernel and both apps use only Node's standard library (`node:http`, `node:readline`, `fetch`). TypeScript is the only dev dependency.

## Quick start

Requires Node.js 22 or later.

```bash
npm install

# Web homelab on http://127.0.0.1:3000
npm run homelab

# Terminal greenhouse (interactive)
npm run greenhouse

# Terminal greenhouse, scripted demo
npm run build && node apps/greenhouse/dist/main.js < apps/greenhouse/demo.txt

# Build everything and run the kernel's property checks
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

- **Frames and subjects.** An adapter turns its world into `Frame { at, subjects[] }`. A subject has an `id`, a `kind`, optional `state`, numeric `metrics`, and `lastSeenAt` for heartbeats. The kernel does not know what a container or a sensor is.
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

await kernel.ask("Is plex okay?");            // GhostMessage, maybe with a proposal
await kernel.confirm(proposalId);             // the only way an action runs
kernel.cancel(proposalId);
await kernel.speak(messageId);                // audio for kernel-written text only
kernel.state();                               // frame, facts, alerts, proposals, messages, rules
```

A rule is any object with `id`, `description`, `severity`, `initialMemory()`, and a pure `evaluate(frame, memory, ctx)`. See `newHotContainer` in [`apps/homelab/src/haunting.ts`](apps/homelab/src/haunting.ts) for a custom rule.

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
| `HAUNTED_POLL_INTERVAL_MS` | `5000` (homelab), `2000` (greenhouse) |
| `HAUNTED_LOG_LEVEL` | `info` (homelab), `error` (greenhouse); `debug` for more |

Speech models and their voice names change over time. The current list, with each model's voices and formats, is at <https://openrouter.ai/api/v1/audio/speech/models>. When you change `HAUNTED_TTS_MODEL`, pick a voice and format from that list.

Homelab only: `HAUNTED_HOST` (default `127.0.0.1`), `HAUNTED_PORT` or `PORT` (default `3000`), `HAUNTED_ALLOWED_ORIGINS` (comma-separated extra browser origins), `HAUNTED_SIM_SEED`.

## The apps

### Haunted Homelab (web)

Status panel for the host, filesystems, and containers; alert cards with Confirm and Cancel; chat; an incident simulator (CPU spike, memory leak, disk full, container crash, restart loop). Voice is off until you click **Wake the ghost**. It uses OpenRouter TTS when a key is set, otherwise the browser's speech synthesis.

Demo: stage **container crash** on `plex`, ask "Is plex okay?", click **Confirm** on the restart proposal, and watch the recovery and the follow-up check.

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

## Deploy the Homelab demo

**Render (free):** click the button above, or create a Blueprint from this repository. [`render.yaml`](render.yaml) builds with `npm ci && npm run build` and starts the Homelab server; Render's `PORT`, `RENDER`, and `RENDER_EXTERNAL_URL` are picked up automatically, so it listens on `0.0.0.0` and accepts browser requests from its own URL. Adding `HAUNTED_OPENROUTER_API_KEY` is optional. Without it, the public demo runs in template mode and costs nothing.

**Docker:**

```bash
docker build -t haunted-kernel .
docker run --rm -p 3000:3000 haunted-kernel                                  # Homelab on http://localhost:3000
docker run --rm -it haunted-kernel node apps/greenhouse/dist/main.js        # Greenhouse in your terminal
```

The public demo has no login. Anyone with the URL can chat and stage incidents, but actions only touch the simulator, chat and speech are rate-limited per visitor, and `HAUNTED_DAILY_LLM_CALLS` caps AI spend. Also set a credit limit on the OpenRouter key if you add one.

## Built with Kiro

Everything Kiro used lives in [`.kiro/`](.kiro):

- **Spec:** [`.kiro/specs/haunted-kernel`](.kiro/specs/haunted-kernel)
  - [`requirements.md`](.kiro/specs/haunted-kernel/requirements.md): 8 requirements written as EARS acceptance criteria.
  - [`design.md`](.kiro/specs/haunted-kernel/design.md): architecture, design decisions, and 13 numbered correctness properties.
  - [`tasks.md`](.kiro/specs/haunted-kernel/tasks.md): tasks in waves, each tied to requirement numbers.
- **Property checks:** [`scripts/check.mjs`](scripts/check.mjs) checks every property in the design (P1–P11, A1–A2). Examples: "a proposal runs at most once under concurrent confirms", "invented numbers never reach the user", "action handlers have exactly one call site".
- **Hooks:**
  - [`check-after-task`](.kiro/hooks/check-after-task.json) runs `npm run check` when a spec task completes.
  - [`typecheck-on-save`](.kiro/hooks/typecheck-on-save.json) type-checks on every TypeScript save.
  - [`kernel-domain-guard`](.kiro/hooks/kernel-domain-guard.json) flags domain words (container, sensor, pump, …) that leak into the kernel.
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
apps/homelab/   simulator, haunting config, node:http server, static web UI
apps/greenhouse/ simulator, haunting config, terminal UI, demo script
scripts/check.mjs  property and architecture checks for the kernel
.kiro/           spec, hooks, and steering
docs/            demo video and screenshots
```

## License

[MIT](LICENSE)
