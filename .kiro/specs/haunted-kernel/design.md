# Design: Haunted Kernel

## Overview

The kernel is one package with no runtime dependencies. Adapters own everything domain-specific. UIs subscribe to a single event stream and call four commands (`ask`, `confirm`, `cancel`, `speak`).

```mermaid
flowchart LR
  Src[Source] -- Frame --> Eng[evaluate: pure]
  Eng -- raised / resolved Findings --> Q[per-key alert queue]
  Q --> Ghost[Ghost: alert text]
  Ghost --> Alert[Alert + GhostMessage]
  Q -- propose(finding) --> PS[ProposalStore]
  Ask[ask] --> GhostR[Ghost: reply] -- guard / retry / template --> Msg[GhostMessage]
  GhostR -- draft proposal --> Val{registered action?<br/>current subject?} -- yes --> PS
  PS -- confirm only --> Run[ActionSpec.run] --> Src
  Run --> Verify[expect() recovery check]
  Alert & Msg & PS --> Events[[kernel.on]]
```

## Modules

| Module | Responsibility | Requirements |
|---|---|---|
| `types.ts` | Subject, Frame, Finding, Alert, Proposal, GhostMessage, Logger | 1, 3 |
| `rules.ts` | `evaluate`, `diff`, built-in rules, `source_unavailable` | 2 |
| `facts.ts` | fact lines, quantity extraction, `factGuard` | 3, 4 |
| `ghost.ts` | alert text and replies with guard, retry, fallback | 4 |
| `persona.ts` | deterministic templates and LLM style | 4 |
| `proposals.ts` | pure transitions + `ProposalStore`, the only holder of handlers | 5 |
| `llm.ts`, `env.ts` | provider interfaces, timeouts, daily budget, OpenRouter over `fetch` | 4, 6, 8 |
| `messages.ts` | bounded message store with audio cache | 6 |
| `kernel.ts` | polling, alert queues, chat, confirm, recovery checks, events | all |
| `logger.ts` | JSON-lines logger that redacts secrets | 8 |

## Key decisions

1. **Rules carry their own memory inside engine state.** Sustained thresholds, transition latches, and flap windows need history. Keeping it in returned state (not closures) keeps `evaluate` pure and replayable.
2. **Time comes from the frame.** Rules never read a clock, so a frame replay produces the same findings.
3. **Formatted strings are the unit of truth.** The fact guard compares the exact strings the formatters produce; `97.3%` and `97%` are different facts. Bare numbers in replies must appear somewhere in the evidence.
4. **Digits inside identifiers are not quantities.** The guard's pattern skips digits glued to words (`x13`, `sensor-3`) so names do not trip it.
5. **Handlers are sealed in `ProposalStore`.** The registry is copied into a private field; the kernel only sees `catalog()` (names, labels, descriptions) and `allows()`. The architecture check counts `.run(` call sites.
6. **Confirm commits before it runs.** The state transition to `confirmed` happens synchronously, so a concurrent second confirm is rejected.
7. **Alert events precede their messages.** UIs can render the alert before the chat line that references it.
8. **Speech by id.** There is no API that voices caller text.
9. **Templates are first-class.** The kernel must be fully usable offline; the LLM only improves wording.

## Correctness properties

Each is checked by `scripts/check.mjs` (`npm run check`).

| # | Property | Requirement |
|---|---|---|
| P1 | `evaluate` never mutates inputs and is deterministic | 2.1 |
| P2 | Sustained threshold raises once after `forMs`, never duplicates, resolves when clear | 2.2, 2.4, 2.5 |
| P3 | `stateIs` with `after` ignores subjects never seen in the prior state | 2.2 |
| P4 | Heartbeat and flapping rules fire at their limits | 2.2 |
| P5 | A failed read raises `source_unavailable` once and keeps other alerts | 2.6 |
| P6 | The fact guard rejects any number not in the evidence | 4.2 |
| P7 | Alert text must quote subject and measured value, stay within 40 words, and pass the guard | 4.1 |
| P8 | A proposal runs at most once under concurrent confirms | 5.4 |
| P9 | Proposals expire after the TTL with an inclusive boundary | 5.5 |
| P10 | Invented numbers never reach the user; bad LLM proposals are dropped; nothing runs without confirm | 4.3, 5.1, 5.3 |
| P11 | Speech voices only stored messages and caches audio | 6.2 |
| A1 | Kernel source has no domain words | 1.3 |
| A2 | Action handlers have exactly one call site, in `ProposalStore.confirm` | 5.1 |

## Apps

| | Homelab | Greenhouse |
|---|---|---|
| Subjects | host, filesystems, containers | three beds, one pump |
| Built-in rules | `threshold` ×3, `stateIs` ×2 | `threshold` ×2, `missingHeartbeat`, `flapping` |
| Custom rule | `new_container_cpu` | none |
| Actions | restart, stop | open_vent, water, reboot, lock_pump |
| UI | `node:http` + SSE + static HTML/CSS/JS | `node:readline`, scriptable via stdin |
| Voice | OpenRouter speech or browser speech | text only |

## Error handling

- Source read failure or timeout: `source_unavailable` alert; polling continues.
- LLM error, timeout, or budget exhausted: template text; logged at `warn`.
- Handler error: proposal stays `confirmed`, the ghost reports the error text, no retry.
- Listener error: logged; other listeners still run.
