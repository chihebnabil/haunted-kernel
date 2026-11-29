# Requirements: Haunted Kernel

## Introduction

Haunted Kernel is a small, domain-agnostic core that generalizes ideas first built in Haunted Homelab (a separate project). It watches a stream of frames, evaluates pure rules, raises alerts with evidence, lets an LLM speak only numbers present in that evidence, and runs actions only after explicit human confirmation. Two apps in unrelated domains prove the kernel is reusable: a web séance board for CI/CD pipelines and a terminal UI for a greenhouse.

## Glossary

- **Kernel**: the `@haunted/kernel` package. Knows nothing about pipelines, sensors, or any domain.
- **Adapter**: app code that maps a domain onto Subjects and supplies rules, metric formatting, actions, a proposal policy, and a persona.
- **Subject**: one watched thing with an `id`, a `kind`, an optional `state`, numeric `metrics`, and an optional `lastSeenAt` heartbeat.
- **Frame**: all Subjects read at one moment (`at`, epoch ms).
- **Source**: the adapter's frame provider (`read()`), plus optional `context(id)` evidence lines.
- **Rule**: a pure function from (frame, rule memory, previous frame) to hits and new memory.
- **Finding**: a rule hit for one Subject, with `measured`, `summary`, and `evidence`. Keyed `${ruleId}:${subjectId}`.
- **Alert**: a Finding plus ghost-written text and status (`active` or `resolved`).
- **Fact guard**: the check that every number in LLM text appears in the evidence.
- **Proposal**: a suggested action (`action`, `target`, `reason`) waiting for confirmation.
- **Ghost message**: any text the kernel produced (alert, recovery, reply, action, verification), stored by id.

## Requirement 1: Domain-agnostic input

**User story:** As an adapter author, I want to describe my world as Subjects and Frames, so that I can reuse the kernel without changing it.

1. THE Kernel SHALL accept Frames from `Source.read()` on a fixed poll interval.
2. THE Kernel SHALL accept Frames pushed with `ingest(frame)` and evaluate them exactly like polled Frames.
3. THE Kernel source code SHALL NOT reference any adapter domain (pipelines, runners, commits, containers, sensors, beds, pumps).
4. WHEN a read takes longer than the read timeout (default `min(pollInterval, 10 s)`), THE Kernel SHALL treat it as a failed read.
5. WHILE a read is in flight, THE Kernel SHALL skip new poll ticks instead of overlapping reads.

## Requirement 2: Pure rules

**User story:** As an adapter author, I want rules that are deterministic and testable, so that alerts are predictable.

1. THE rule engine SHALL be a pure function of (engine state, input, rules, metric specs) and SHALL NOT mutate its arguments or read a clock.
2. THE Kernel SHALL provide built-in rules: `threshold` (above or below, optionally sustained for `forMs`), `stateIs` (optionally only after a transition from given states), `missingHeartbeat`, and `flapping`.
3. THE Kernel SHALL accept custom rules implementing the `Rule` interface.
4. WHEN a condition becomes true for a key that is not active, THE engine SHALL raise exactly one Finding for it.
5. WHEN an active key's condition is no longer true, THE engine SHALL resolve it with the Finding as originally raised.
6. WHEN a read fails, THE engine SHALL raise `source_unavailable` once and SHALL keep all other active Findings.
7. THE Kernel SHALL reject duplicate rule ids at creation.

## Requirement 3: Evidence

**User story:** As an operator, I want every alert to show why it fired, so that I can trust it.

1. EVERY Finding SHALL include a formatted `measured` value and a non-empty list of `{ label, value }` evidence.
2. THE Kernel SHALL format metrics through adapter-supplied `MetricSpecs`, so the UI, prompts, and fact guard see identical strings.

## Requirement 4: Fact-guarded speech

**User story:** As an operator, I want the ghost never to invent numbers, so that I can act on what it says.

1. WHEN the LLM writes alert text, THE Kernel SHALL use it only if it contains the subject label and the measured value verbatim, has at most 40 words, and passes the fact guard against the Finding's evidence; otherwise THE Kernel SHALL use the persona template.
2. WHEN the LLM writes a chat reply, THE Kernel SHALL check every number against the facts, active alert evidence, context lines, and the question. A number with a unit SHALL match the same number and unit.
3. IF a reply fails the fact guard, THEN THE Kernel SHALL ask the LLM to rewrite once, and IF the rewrite also fails, THEN THE Kernel SHALL reply with a template built from facts.
4. WHEN no LLM is configured, or the LLM errors or times out, THE Kernel SHALL reply with templates and SHALL keep working.
5. THE Kernel SHALL cap replies at 120 words.

## Requirement 5: Human-confirmed actions

**User story:** As an operator, I want nothing to change unless I confirm it, so that the ghost cannot break my system.

1. Action handlers SHALL be reachable only from `ProposalStore.confirm` on a pending, unexpired Proposal.
2. WHEN an alert is raised, THE Kernel SHALL ask the adapter's proposal policy for a Proposal and SHALL validate the action and target before creating it.
3. WHEN the LLM suggests a Proposal, THE Kernel SHALL drop it unless the action is registered and the target is a current Subject that the action applies to.
4. A Proposal SHALL run at most once: its status SHALL become `confirmed` before the handler starts, and later confirms SHALL be rejected with `already_confirmed`.
5. A Proposal SHALL expire 5 minutes after creation (configurable); the boundary is inclusive.
6. IF a handler throws, THEN THE Kernel SHALL report the error text and SHALL NOT retry.
7. WHEN an action declares `expect(subject)`, THE Kernel SHALL re-read the Source after the action and report whether the expectation held on consecutive reads (default 2) within 20 s.
8. THE Kernel SHALL reuse an existing pending Proposal with the same action and target instead of creating a duplicate.

## Requirement 6: Voice

**User story:** As an operator, I want to hear the ghost, without anyone being able to make it say arbitrary text.

1. THE Kernel SHALL store every Ghost message by id.
2. `speak(id)` SHALL synthesize only stored Ghost messages and SHALL cache the audio per id.
3. Speech providers SHALL be optional; without one, `speak` returns nothing and apps may use a local voice.

## Requirement 7: Two distinct apps

**User story:** As a judge, I want to see the kernel reused, so that I can tell the core is real.

1. THE repository SHALL contain at least two apps in different domains with different UIs, each depending only on the kernel's public API.
2. THE Pipeline app SHALL provide a web UI: live pipeline stages and run history, runners, the job queue, alerts with evidence and confirm/dismiss, chat, an incident simulator, and voice.
3. THE Greenhouse app SHALL provide a terminal UI that runs interactively or from a piped script.
4. BOTH apps SHALL run without an API key.
5. Every alert template in both apps SHALL quote its subject and measured value, stay within 40 words, and pass the fact guard.
6. Template replies SHALL contain only numbers present in the evidence.

## Requirement 8: Secrets and exposure

1. THE OpenRouter key SHALL come only from `HAUNTED_OPENROUTER_API_KEY` and SHALL be scrubbed from every log line and provider error.
2. THE Pipeline server SHALL bind to `127.0.0.1` by default and SHALL reject cross-origin mutating requests.
3. THE Pipeline server SHALL rate-limit chat and speech per client and SHALL cap LLM calls per day.
