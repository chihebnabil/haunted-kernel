# Tasks: Haunted Kernel

Each task cites the requirements it implements. `*` marks optional work.

## Wave 1: Kernel core

- [x] 1. Define the domain-agnostic data model (`types.ts`). _(1.1, 3.1)_
- [x] 2. Port the shared formatters and word limits from haunted-homelab (`format.ts`). _(3.2, 4.5)_
- [x] 3. Build the pure rule engine with per-rule memory and `source_unavailable`. _(2.1, 2.4–2.7)_
- [x] 4. Implement built-in rules: `threshold` (with `forMs`), `stateIs` (with `after`), `missingHeartbeat`, `flapping`. _(2.2)_
- [x] 5. Generalize the fact sheet and fact guard to any units; skip digits inside identifiers. _(3.2, 4.2)_
- [x] 6. Port the proposal lifecycle as pure transitions plus a `ProposalStore` that seals the action registry. _(5.1, 5.4–5.6, 5.8)_
- [x] 7. Write provider-neutral LLM and speech clients with timeouts, a daily budget, and OpenRouter over `fetch`. _(4.4, 6.3, 8.1, 8.3)_
- [x] 8. Write the ghost: alert text acceptance, JSON reply parsing, guard, one retry, template fallback. _(4.1–4.5)_
- [x] 9. Write `createKernel`: polling with timeout and skip, `ingest`, per-key alert queues, chat, confirm, recovery checks, event stream. _(1.1, 1.2, 1.4, 1.5, 5.2, 5.3, 5.7, 6.1, 6.2)_

## Wave 2: Apps (parallel)

- [x] 10. Homelab simulator with five incidents and a custom `new_container_cpu` rule. _(7.1, 7.2)_
- [x] 11. Homelab `node:http` server: state, SSE, ask, confirm/cancel, speech by id, incidents; origin guard and rate limits. _(6.2, 8.2, 8.3)_
- [x] 12. Homelab web UI: summary, gauges with history, Hauntings with evidence and countdowns, chat, incidents, voice. _(7.2)_
- [x] 13. Greenhouse simulator: beds with heartbeats, a flapping pump, four incidents. _(7.1, 7.3)_
- [x] 14. Greenhouse terminal UI: commands, short proposal numbers, piped scripts with `/wait`. _(7.3, 7.4)_

## Checkpoint A

- [x] 15. `npm run check` passes: builds every workspace and runs the property checks P1–P11 and A1–A2.

## Wave 3: Demo readiness

- [x] 16. Replace the retired default TTS model with one listed by OpenRouter's speech-models endpoint; make the format configurable. _(6.3)_
- [x] 17. Homelab costume: intro curtain (also unlocks audio), fog, moon, display type, apparition on critical alerts; respects reduced motion. _(7.2)_
- [x] 18. Deploy config: `render.yaml` blueprint and a `Dockerfile`. _(8.2)_
- [x] 19. Recorded demo clips for both apps in `docs/`. _(7.1)_
- [ ] 20. Publish a live demo URL. Needs a Render account (one click with the blueprint).
- [ ]* 21. Real Docker adapter for Homelab (socket, TCP, SSH), ported from haunted-homelab.
- [ ]* 22. Third adapter (for example CI pipelines) to show the kernel scales beyond two apps.
