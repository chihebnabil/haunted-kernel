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

- [x] 10. Greenhouse simulator: beds with heartbeats, a flapping pump, four incidents. _(7.1, 7.3)_
- [x] 11. Greenhouse terminal UI: commands, short proposal numbers, piped scripts with `/wait`. _(7.3, 7.4)_
- [x] 12. ~~Homelab web app~~, replaced in task 22 so this entry does not overlap the separate Haunted Homelab project.

## Checkpoint A

- [x] 13. `npm run check` passes: builds every workspace and runs the design checks P1–P11 and A1–A2.

## Wave 3: Demo readiness

- [x] 14. Replace the retired default TTS model with one listed by OpenRouter's speech-models endpoint; make the format configurable. _(6.3)_
- [x] 15. Web costume: intro curtain (also unlocks audio), atmosphere, display type, an apparition on critical alerts; respects reduced motion. _(7.2)_
- [x] 16. Deploy config: `render.yaml` blueprint and a `Dockerfile`. _(8.2)_

## Wave 4: Distinct second app and property-based tests

- [x] 17. Pipeline simulator: four pipelines with build → test → deploy runs, an automatic retry on failure, runners with heartbeats, a job queue, five incidents. _(7.1, 7.2)_
- [x] 18. Pipeline haunting: `threshold` and `missingHeartbeat` rules, a custom build-time regression rule with per-pipeline baselines, six actions with recovery checks, release-engineer persona. _(2.2, 2.3, 5.2, 5.7)_
- [x] 19. Pipeline web UI: candle-lit lanes, tombstone run history, runners, queue meter, curses with rituals, séance chat, voice. _(7.2)_
- [x] 20. Kernel: withdraw an alert's pending proposal when the alert resolves on its own. _(5.2)_
- [x] 21. fast-check property tests for the engine, fact guard, proposals, end-to-end replies, and both apps' templates; fix every template they caught speaking unbacked numbers. _(2, 4, 5, 7.5, 7.6)_
- [x] 22. Remove the Homelab app; point deploy config, docs, and the domain guard at the Pipeline app.
- [x] 23. Re-record the demo with both apps running live (the greenhouse segment drives the real CLI process).

## Checkpoint B

- [x] 24. `npm run check` passes: design checks and property tests.

## Open

- [ ] 25. Publish a live demo URL. Needs a Render account (one click with the blueprint).
- [ ]* 26. Real CI adapter (GitHub Actions REST API) behind the same `Source` interface.
