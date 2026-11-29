---
inclusion: always
---

# Haunted Kernel: project steering

npm workspaces monorepo: `packages/kernel` (`@haunted/kernel`) and two apps, `apps/pipeline` (web, CI/CD) and `apps/greenhouse` (terminal). The kernel must stay domain-agnostic: no pipeline, runner, sensor, or other domain words in `packages/kernel/src`.

## Code style

- TypeScript strict, `NodeNext`: relative imports end in `.js`; type-only imports use `import type`.
- No runtime dependencies. Use the Node standard library and `fetch`. Ask before adding a package.
- Format every displayed or spoken number through `MetricSpecs` and the formatters in `packages/kernel/src/format.ts`, so the UI, the prompt, and the fact guard agree.
- Rule `evaluate` functions are pure: no clock reads, no mutation of the frame or memory; return new memory.

## Rules that must not break

- Action handlers are reachable only through `ProposalStore.confirm`. No route, LLM output, or alert may call an adapter action directly.
- LLM proposals are validated against the action registry and the current subjects before a proposal is created.
- Every LLM reply passes `factGuard`; alert text passes `acceptAlertText`. On failure use persona templates, never unchecked text.
- Speech is requested by message id only (`kernel.speak(id)`). Never add an endpoint that voices client-supplied text.
- The OpenRouter key comes only from `HAUNTED_OPENROUTER_API_KEY`, is passed to `createLogger({ secrets })`, and never appears in logs, errors, or responses.
- The pipeline server binds to `127.0.0.1` by default; mutating routes pass the origin check.
- Templates are not exempt from the fact guard: never put a count or constant in template text unless it is also in the evidence.

## Spec

The source of truth is `.kiro/specs/haunted-kernel` (requirements, design, tasks). Cite requirement numbers, for example `(Requirement 5.4)`, when code implements one. A new guarantee gets a numbered property in `design.md` and a check in `scripts/check.mjs`.

## Commands

- `npm run check` builds every workspace and runs the kernel property checks. Run it before calling a task done.

- `npm run build` builds all workspaces; `npm run typecheck` type-checks them.
- `npm test` runs the fast-check property tests once (`node --test`). New kernel guarantees get a property test as well as a design check.
- `npm run pipeline` and `npm run greenhouse` are long-running. Ask the user to start them.
- For a non-interactive greenhouse check: `node apps/greenhouse/dist/main.js < apps/greenhouse/demo.txt`.
