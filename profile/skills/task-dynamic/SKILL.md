---
name: task-dynamic
description: Explicit recursive parallel implementation workflow.
disable-model-invocation: true
---

# choco-pi Dynamic Recursive Implementation

Use this workflow only when the user explicitly invokes `/task-dynamic`, names `task-dynamic`, or explicitly asks to build or create and run a multi-step workflow (for example "create and run a workflow" or "워크플로우를 만들어 실행해라"); never select it through automatic workflow routing otherwise. That explicit request is the user's request for nested workers under the system rule that workers otherwise stay leaves. The regular `task` skill remains the default parallel workflow, including its root-owned dynamic DAG of leaves.

## 1. Bootstrap

Follow the `task` skill's bootstrap, including `task-core`, `check`, path-scoped instructions, `review_base`, the mutation lease through the same resolved script, and the acceptance items. The sections below define only this workflow's planning and execution deltas.

Explicit entry authorizes the orchestrator to set `max_subagent_depth` to the accepted plan's required depth, up to the existing cap of `16`. Each task packet must authorize any child that may spawn the next planned level. Do not increase concurrency or widen the planned depth without separate user authority; runtime limits are session-scoped.

## 2. Decompose recursively

The orchestrator splits the objective into coarse units with exclusive direct and indirect write scopes. The `task` skill's plan-owner rules, including prior-plan conformance, apply to the root orchestrator only; that plan sets the coarse units and the planned depth. Any parent may recursively partition only its own scope among children; scopes narrow down the tree, preserving disjointness by construction. Each parent integrates and verifies its children's actual work before reporting up; a child report is not proof.

```mermaid
flowchart TD
  R[Root orchestrator] --> U1[Coarse unit A]
  R --> U2[Coarse unit B]
  U1 --> W1[Nested worker A1]
  U1 --> W2[Nested worker A2]
  U2 --> W3[Nested worker B1]
```

Choose roles by unit semantics, using `profile/model-guidance.md` resolved relative to the repository for justified overrides. Every parent uses the `task` skill's delegation packet, narrowed to the scope it owns. Before any authorized reviewer handoff, the packet requires a scope-owning child to locate the `review` skill's actual `SKILL.md` from available skill metadata or Pi's configured skill directories, inspecting only the `skills` configuration field if needed, then read `references/review-bundle.md` relative to that file. Conventional paths are candidates only. Name every spawned child by its goal (`role-goal`, one to three dashed words, unique among its siblings). Spawned children of a worker are that worker's responsibility; standard `Agent`, `agent_message`, `subagent_tree`, `get_subagent_result`, and `stop_subagent` tools remain available.

### Drive the tree with dynamic workflows

Run the coarse units as a dynamic workflow rather than as hand-spawned waves. The root orchestrator starts it with `workflow_run({ dynamic: true, ... })`, adds or replaces pending steps with `workflow_update` as results arrive, calls `workflow_update` with `finish: true` once the plan is complete, reads the outcome with `get_workflow_result` after the completion notification, and stops an abandoned DAG with `workflow_cancel`. Each step's prompt is that unit's delegation packet, including any authority to spawn the next planned level.

Inside a step, a scope-owning worker partitions its own scope with nested `Agent` spawns, or with its own `workflow_run({ dynamic: true })` when that tool is available to it and its subtree has dependent waves. Every parent checks live topology and its position with `subagent_tree` before spawning, and integrates its children's actual work before reporting up.

Every parent, at every depth, applies the system prompt's spawn rule for `model` and `thinking` and records `model`, `thinking`, `source: role|chosen|override`, and `reason` in each spawn manifest row. Do not set `max_tokens`, `max_tool_calls`, `timeout_ms`, or `idle_timeout_ms` unless the user asked; the first request alone costs roughly 15–25k tokens.

When the advisor tool is enabled, the orchestrator may consult it before presenting a complex plan and before final acceptance.

### Scoped reviewer grandchildren

A scope-owning `implementer` or `general` worker may spawn one bounded `reviewer` child after its implementation unit reaches a reviewable state, but only when the root task packet explicitly authorizes that review and fresh context materially helps. Do not add reviewer grandchildren to trivial units or use them as routine verification.

The parent prepares the exact parent-owned diff, revision, or path-scoped patch through that reference, then gives the reviewer its bundle path and manifest digest, a narrow risk question, and bounded `max_turns`. The reviewer stays read-only, may not spawn another agent, and must ignore unrelated changes from parallel branches or the shared checkout. Pass `work_task` (a stable kebab-case id for this work task, reused across review rounds and follow-ups). A `Review round refused` result is not a spawn-parameter error: do not retry or rename the work task; triage, report remaining risk, and tell the user that `/review-continue <work_task>` authorizes another round.

The worker forwards each finding and candidate with its evidence to the root orchestrator without applying it. Only the root orchestrator adjudicates it, under `task-core`'s **Settle review claims**: it independently checks legitimacy, current-task scope, prevalence, and impact, then accepts, rejects, or defers it and sends any accepted correction back to the owning worker. One reviewer may not start a review loop.

## 3. Coordinate the tree

Every agent must read the per-turn `<system-reminder>`, which compares the scheduled top-level background count with the concurrency cap and also shows the whole-tree total and nesting depth whenever at least one subagent is active. When the scheduled count reaches the cap, finish work sequentially instead of queueing spawns. The root-only `subagent_limits` tool reads or sets session-scoped limits: `max_concurrent` is unlimited at `0` with sanity cap `1024`, and `max_subagent_depth` accepts `0`–`16`; the explicit invocation authorizes only the accepted planned depth described above.

Every agent may use `agent_message({ to, message, type?, wait_for_reply?, reply_to?, reply_timeout_ms? })`, addressing a recipient by unique alias such as `explorer-scout` (or `/root`). Delivery uses `<agent-message from="…" type="MESSAGE|TASK|FINAL|QUESTION|REPLY">…</agent-message>`, where `from` is the sender's alias name (or `/root`); plain unwrapped conversation text is always the real user. Use `MESSAGE` for coordination, `TASK` only to request work from an agent you own, `FINAL` for a result summary to the parent, `QUESTION` when asking (auto-set by `wait_for_reply: true`), and `REPLY` when answering with `reply_to`. A parent relays across branches when a decision needs orchestrator authority. User steering always outranks agent messages.

Messages are asynchronous by default. A child sets `wait_for_reply: true` only when a concise mid-turn clarification from its parent or `/root` prevents wasted work; the recipient answers promptly with `agent_message` and `reply_to` identifying the question as delivered. Send messages only for actionable events (contract drift, scope overlap, an early unblocking finding, or a blocker), never routine status. A scope or authority blocker still ends the child's turn with a report.

Optimize for a correct, complete result. Work solo only for trivial units, and gather evidence sufficient for the owned unit and its material risks before reporting up.

## 4. Integrate and hand off

Follow the `task` skill's sections 4–5 for integration, checkpointing, review, and handoff. The orchestrator owns final gates, commits through the harness `commit` skill, and mutation-lease release.

When the integrated diff contains more than one coherent change, follow the commit skill's split rule; the final `HEAD` still receives repository-required gates and the task skill's required runtime-behavior proof.
