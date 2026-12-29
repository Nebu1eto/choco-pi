# choco-pi-subagents — module map and extension seams

This document exists for the choco-pi phases that build **on top of** the
vendored core: focused-agent fullscreen takeover, dismissible side
conversations, and dynamic workflow fan-out. It maps the modules that matter and
names the exact attachment point for each of those three, so a later phase does
not have to re-derive them from a 3,000-line entry file.

Most sections are a module map. Seams A, B and C record the implemented
focus-mode, side-conversation and dynamic-workflow designs so future changes can
compose with their UI ownership, scheduling and delivery rules.

Current choco-pi additions over the vendored core are fullscreen subagent focus,
dismissible read-only `/btw` conversations, root-orchestrated dynamic DAG
workflows, runtime limits, and tree-wide agent messaging.

## Load path

`package.json` declares `pi.extensions: ["./src/index.ts"]`. Pi loads that
TypeScript through jiti; there is no build step. `src/index.ts` exports a single
default factory `(pi: ExtensionAPI) => Promise<void>` (it awaits the initial
agent-file load before registering tools), plus two helpers the widget layer
shares (`formatToolsSuffix`, `renderRunningAgentStatus`).

The factory registers nothing at call time. Everything — the RPC handlers, the
`subagents:ready` broadcast, the widget, the fleet list, the autocomplete
provider — is wired on the first bound `session_start`, because pi runs every
extension factory before applying an agent's `extensions:` filter and only
delivers lifecycle events to the survivors. A subagent session that filtered
this extension out must stay completely silent.

## Modules

### Orchestration core

| Module                      | Role                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `index.ts`                  | Composition root: loads settings and agent files, creates the shared activation state and runtime, then calls each `extension/` module installer in the original registration order.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `extension/*.ts`            | The factory body, one module per concern: `runtime.ts` (shared state and module bindings), `notifications.ts`, `manager-setup.ts`, `registry.ts` (manager registry and spawn entry points), `scheduler.ts`, `revival.ts`, `session-lifecycle.ts`, `mention-input.ts`, `fleet-view.ts`, `workflow-manager.ts`, `stop-integration.ts`, `background-work.ts` (the `choco-pi:background-work/v1` participant reporting owned subagents, workflows with running or pending steps, and undelivered completion notices per root), `settings-state.ts`, `background-resume.ts`, the tool modules (`agent-tool.ts`, `workflow-tools.ts`, `agent-control-tools.ts`), the menus (`agents-menu.ts`, `settings-menu.ts`), `commands.ts`, and the stateless `helpers.ts` and `notification-format.ts`. |
| `agent-manager.ts`          | Record lifecycle: spawn, queue, concurrency, abort, steer, resume, completion callbacks, globally unique handle allocation and tombstones, `maxConcurrent` scheduling. Before disposing an owned child session it invokes the optional owner cleanup bridge. Workflow steps carry aggregate/step ids but otherwise use this lifecycle unchanged.                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `child-session-cleanup.ts`  | Optional cross-extension disposal seam: resolves shell and Codex cleanup registries, invokes each callable `cleanupOwner` with the child session id, and contains malformed registries and cleanup failures independently without delaying `AgentSession.dispose()`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `workflow.ts`               | pi-schema workflow definition, graph/type/reference validation, bounded prompt rendering, mutable DAG scheduler, failure policy, cancellation and aggregate results. The runner interface keeps scheduling tests independent of live agents.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `agent-runner.ts`           | Builds and drives the child `AgentSession`: tool allow/denylists, always-on child messaging, `ext:` narrowing, extension filtering, model runtime inheritance, turn limits, final-status classification.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `agent-types.ts`            | The registry of spawnable types: defaults overlaid by user agents, `enabled` filtering, `resolveType`/`resolveSpawnType`, fallback policy.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `review-rounds.ts`          | Per-work-task review-round ledger (3 per task, 9 per session, constants), single-use admission tickets, `/review-continue` grants and the refusal texts. `agent-manager.ts` refuses review-role launches without a ticket; `index.ts`, `nested-tools.ts` and `workflow_run` admit before launching.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `nested-tools.ts`           | The scoped `Agent`/`get_subagent_result`/`stop_subagent` a subagent receives when its frontmatter sets `allowed_subagents`, plus the depth cap.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `limits.ts`                 | Pure runtime-limit and turn-start reminder formatting, root/nested persisted status registration, plus the root-only `subagent_limits` tool.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `messaging.ts`              | Pure tree-path computation, whole-tree recipient resolution, agent-message envelope formatting/parsing and delivery classification.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `agent-message.ts`          | Root/nested `agent_message` tool delivery through child sessions, `pendingSteers`, or the root follow-up queue; emits `subagents:message`. `wait_for_reply` QUESTION/REPLY waits live in `manager/reply-wait.ts`: a matching reply settles the wait before `session.steer`, the waiter releases its pool slot and reacquires it ahead of queued spawns, and the idle watchdog pauses while the wall-clock budget keeps running.                                                                                                                                                                                                                                                                                                                                                          |
| `cross-extension-rpc.ts`    | `subagents:rpc:ping` / `:spawn` / `:stop` over the `pi.events` bus, with scoped reply channels.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `revival-journal.ts`        | Durable revival contract: the pi-schema `subagent-journal` entry, latest-wins reduction per root session id, the startup decision for each saved agent (revive, re-arm a usage wait, keep dormant, capped) and the interruption prompt.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `session-file-ownership.ts` | Process-global claims on child session files. They survive `/reload`, so a revival never opens a file that the previous runtime's run is still writing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `worktree-probe.ts`         | Async check that a saved worktree still exists before a revival adopts it; the missing case names the branch that holds the work.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

`subagents:message` is a cross-extension event with `{ from, to, toId, type,
queued }`; paths are canonical tree identities and `toId` is undefined for
`/root`.

`subagent-tree.ts` backs the root `subagent_tree` and
`get_subagent_status` tools, and the child `subagent_tree`, which lists only
records sharing the caller's admission root and marks the caller `<- you`. Both read `manager.listAgents()` (nested records
included) and never touch read claims, consumption, status, or steering, so
`get_subagent_result` stays direct-children-only and consume-once. The same
module reports one `subagent-descendant-failure` root message per failed nested
generation (`error`, `budget_exceeded`, `watchdog_stopped`) with
`triggerTurn: false`, beside the unchanged owner delivery, and counts failed
nested records for the fleet status line (`· F failed`). Both tool names sit
in `SUBAGENT_TOOL_NAMES`, so children never inherit them, and the Codex
code-mode bridge does not exclude them.

The child-session cleanup bridge is deliberately one-way and optional. The
subagents package imports neither cleanup implementation; it looks up the shell
manager and Codex transport process-global registries only at AgentManager-owned
disposal points. Each `cleanupOwner` starts before `AgentSession.dispose()`.
Returned promises are observed only to contain rejection and never extend the
synchronous disposal path. Independent lookup and invocation containment keeps
one malformed or failing registry from blocking the other.

### Configuration

| Module                                                     | Role                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `custom-agents.ts`                                         | Parses `agents/*.md` frontmatter into `AgentConfig`. Async: `loadCustomAgents` reads with `fs/promises` only (no synchronous filesystem call), the three directories concurrently, then applies them in precedence order. Discovery precedence: global < `.agents/agents/` < `.pi/agents/`; a winner replaces the shadowed file wholesale (no merge) and warns `loads from …, shadowing …`. Unknown keys and deprecated `default_model`/`default_thinking` warn. Unparseable files are skipped with a warning unless `strictAgentFiles`.                                       |
| `agent-reload.ts`                                          | Generation-guarded reload into the process-global registry: each reload snapshots cwd and a generation before awaiting; a load overtaken by a newer reload never registers and its caller settles with the newer one. `reregister` replays the last load without I/O (settings appliers); `invalidate` retires in-flight loads at session shutdown.                                                                                                                                                                                                                            |
| `default-agents.ts`                                        | The three built-ins (`general-purpose`, `Explore`, `Plan`), skipped entirely under `disableDefaultAgents`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `settings.ts`                                              | Settings load/save through `@choco-pi/shared/agent-settings` and the `subagents:settings_loaded` / `changed` events. Layers: code defaults, the read-only bundled defaults at `<agentDir>/subagents.json` (installer symlink, or a regular copy equal to `profile/subagents.json`), then `chocoPi.subagents` in `<agentDir>/settings.json`. Activation migrates a regular user `subagents.json` once, then loads; saves store only fields that differ from the bundled defaults and are serialized in call order. `.pi/subagents.json` is not read; it gets a one-time notice. |
| `invocation-config.ts`                                     | Collapses agent frontmatter and caller parameters into one invocation (`resolveAgentInvocationConfig`), and owns the shared `isolation` parameter schema.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `model-resolver.ts`, `model-scope.ts`, `enabled-models.ts` | Forgiving `model:` resolution and the Model Scope gate. `enabledModels` loads asynchronously per cwd (mtime/size revalidation, shared in-flight load); the synchronous gate reads the cached snapshot, which every async spawn entry point ensures first.                                                                                                                                                                                                                                                                                                                      |
| `skill-loader.ts`, `memory.ts`                             | Skill inheritance and per-agent memory scopes. Async; `runAgent` loads skills and the memory block concurrently with `detectEnv`.                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `fs-async.ts`                                              | Non-blocking helpers: `pathExists`, `readTextIfExists`, exclusive (`wx`) create. No module under `src/` calls a synchronous `node:fs` or blocking child-process API.                                                                                                                                                                                                                                                                                                                                                                                                           |

### Execution context

| Module                                                                                                 | Role                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `worktree.ts`                                                                                          | `isolation: "worktree"` — create, work-path resolution for a subdirectory cwd, base-SHA capture, preservation commit on a `pi-agent-*` branch (`--no-verify`, never signed), prune. A worktree is kept, and its path and the Git error reported, when saving fails or when removing it would lose uncommitted files or a nested repository; nothing removes a kept worktree later. Async git (`execFile`); the manager creates the worktree in the run's preparation step and rechecks ownership after it. |
| `schedule.ts`, `schedule-store.ts`                                                                     | Cron and interval jobs (`croner`), persisted across sessions. Async store: `wx` PID lock with timer back-off, per-store mutation chain, temp+rename save.                                                                                                                                                                                                                                                                                                                                                  |
| `group-join.ts`                                                                                        | Holds a group of background agents and delivers one consolidated notification.                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `output-file.ts`                                                                                       | Per-agent `.output` JSON-lines transcript under `<tmpdir>/choco-pi-subagents-<uid>/`, compaction-safe streaming. One async write queue per file keeps entry order; failures warn.                                                                                                                                                                                                                                                                                                                          |
| `abortable.ts`, `child-context.ts`, `context.ts`, `env.ts`, `usage.ts`, `status-note.ts`, `prompts.ts` | Cancellation, child-session detection, message extraction, environment block, token accounting, result status notes, prompt assembly.                                                                                                                                                                                                                                                                                                                                                                      |

Root and nested sessions add a hidden `subagent-status` custom message from
`before_agent_start` only while the shared ownership tree is active. Pi persists
that message before sending it to the model after the user prompt, so the next
reconstructed request retains the exact prior request followed by its assistant
response; the next turn's status message appends after that prefix. Each message
labels itself as a turn-start snapshot that becomes historical after its turn,
reports scheduled/cap and whole-tree counts, and carries the inherited depth
ceiling plus a nested session's current depth. No `context` handler is registered,
so provider/tool loops cannot duplicate reminders inside one agent-run start.

Each runner invocation (spawn, foreground or background resume, revival,
workflow step) sums its own assistant-message usage per provider and model and,
when the runner settles, `manager/usage-report.ts` appends one `pi.appendUsage`
record per model with `kind: "subagent"` and the agent's alias as `note` into
the session that owned the run when it started. A resumed or revived run reports
only usage produced by that invocation. Nested agents are records of the same
manager and report themselves, so a parent record never includes grandchild
usage. A run that settles after its session was replaced writes nothing: a
different current session id skips the append and a stale extension API error is
contained.

### Prompt mentions (`@handle`)

| Module                | Role                                                                                                                      |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `mention.ts`          | `parseMention`, handle derivation and collision numbering, `@main` reservation, `@agent-` alias stripping.                |
| `mention-clone.ts`    | The off-screen session clone that writes an agent's starting prompt from the conversation, holding only the `Agent` tool. |
| `ui/agent-mention.ts` | The autocomplete provider stacked on pi's own, merging handle rows into the file suggestions.                             |

### UI

| Module                                                          | Role                                                                                                                                                                                                   |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ui/agent-tree.ts`                                              | Pure parent-first tree ordering used by the fleet panel; siblings retain `startedAt` order and orphan records remain visible.                                                                          |
| `ui/agent-widget.ts`                                            | Pure agent-label, activity, duration, and token rendering helpers shared by the fleet panel and notifications.                                                                                         |
| `ui/fleet-panel.ts`, `ui/shell-section-contract.ts`             | Unified `aboveEditor` main/agent/shell roster, status, timer, input router, focus actions, and optional shell-provider contract.                                                                       |
| `ui/conversation-viewer.ts`                                     | The live conversation overlay: scroll, stop, steering/reply and focus handoff. Ordinary messages use the main transcript components; agent-message envelopes render as a sender/type header plus body. |
| `ui/notification-render.ts`                                     | Pure completion and compact `subagents:message` notification formatters, independent of host/TUI side effects.                                                                                         |
| `ui/side-conversation.ts`                                       | BTW launch defaults, dismissible overlay ownership, continuation, and notice-only completion delivery.                                                                                                 |
| `preferences-section.ts`                                        | Shared `/agents` and `/preferences` setting rows, numeric ranges, live appliers, and the private root-owned preferences provider.                                                                      |
| `ui/schedule-menu.ts`, `ui/select-item.ts`, `ui/viewer-keys.ts` | Scheduled-job menu, list row formatting, keybinding resolution through `tui.select.*`.                                                                                                                 |

## The choco-pi role convention is not an upstream feature

Upstream treats frontmatter `model:` / `thinking:` as authoritative. In this
fork they are **overridable role defaults**, and `model_locked: true` restores
the pin. `default_model:` / `default_thinking:` are deprecated aliases that
promote into `model` / `thinking` with a load warning.

Precedence in `resolveAgentInvocationConfig` (mirrored in `runAgent` for direct
runner callers):

| Role file                         | Effective model / thinking              | `modelSource` |
| --------------------------------- | --------------------------------------- | ------------- |
| `model_locked: true`              | role value; caller value ignored, noted | `pin`         |
| not locked, caller passes a value | caller value                            | `caller`      |
| not locked, caller passes none    | role value                              | `default`     |
| neither declares a model          | parent session runtime, with a note     | `inherit`     |

The caller tier is how an orchestrator moves a unit off an overloaded
provider. `requireExplicitModel` (default on) refuses a fresh `Agent` spawn
that omits `model` or `thinking`, naming the role's declared values and
definition file, so a shadowing `.agents/agents` file without a model cannot
silently hand the child the orchestrator's model. Resume, `/btw`, RPC,
schedules and workflow steps are exempt. Every spawn result, the
`subagents:record` entry and the completion notification carry a
`Model: … (source: …) · thinking: … · definition: …` line.
`tests/model-defaults.test.ts` covers the table.

## Seam A — focused agent fullscreen takeover

The modal remains the default conversation viewer. The FleetPanel selection
doubles as the focus: moving the cursor with ↑/↓ onto
a subagent row focuses that agent, and moving onto `main` restores the
orchestrator. **f** still focuses the selected row explicitly; the
modal also exposes **f focus**. Focus mode uses the existing
`ConversationViewer` with `profile: "focus"`, so message extraction, tool-call
rows, nested `Agent` calls, activity text and `session.subscribe()` streaming
stay on the same data flow. Pi's main transcript scroll view owns clipping and
follow-end behavior in this profile instead of the modal's 70% viewport. The
viewer also owns its tool/bash expansion flag and renders the focused session's
steering and follow-up queues in place of Pi's root pending-message area, with
each pending value clipped to its first terminal line before width truncation.

### State machine

```text
orchestrator (default)
  -- FleetPanel ↑↓ onto an agent row / FleetPanel f / modal f --> focused(agentId, session)
focused(agentId, session)
  -- FleetPanel ↑↓ onto main or a [btw] row / session switch / shutdown --> orchestrator
focused(A) -- ↑↓ onto B / focus(B) --> orchestrator -- focus(B)
```

Esc is not part of this machine. In FleetPanel it only leaves list navigation,
and the focused editor adapter swallows it, so a prompt addressed to a subagent
can neither exit focus by accident nor interrupt the main session. The adapter
asks `hasSwitcher()` (wired to FleetView plus `hasAgentRows()`) first: with agent
rows turned off there is no other way back, so Esc still exits. `/btw` rows
are excluded from selection-focus because they own a dismissible overlay opened
with Enter; selecting one restores the orchestrator transcript.

A finished agent may remain focused as a read-only transcript. Submitting text
there is consumed and retained in the editor; it never falls through to the
orchestrator. A running or queued target sends through `AgentManager.steer` and
emits `subagents:steered`. A settled target with a live session is resumed in the
background through `AgentManager.resume`, the same path `/btw` replies use; only
a session-less record rejects input, with the draft restored. The focused agent
owns any nested children, so steering is always addressed to its top-level
record id rather than a child tool call.

### Host patches held while focused

`ui/focus-mode.ts::FocusedAgentController` holds three instance-scoped adapters:

1. `focused-conversation-render` wraps Pi's first TUI root, the stable main
   document container, and returns the focused `ConversationViewer` output.
   The orchestrator container and its streaming components remain mounted and
   continue receiving events behind the adapter; no conversation state is
   copied or cleared.
2. A second instance-local render adapter wraps Pi's root pending-message
   sibling. It ignores the mounted orchestrator queue while focused and renders
   only the active child session's live `getSteeringMessages()` and
   `getFollowUpMessages()` values. While this adapter hides the root queue, the
   editor adapter also claims the configured `app.message.dequeue` action so Pi
   cannot move an orchestrator message into the focused prompt. A focus switch
   restores and disposes the old viewer/subscription before installing the new
   renderer, so the old child and main queue cannot leak into the next focused
   frame.
3. `focused-editor-input` wraps the current editor instance's `handleInput`.
   It snapshots the orchestrator draft, presents an empty focused buffer, and
   temporarily substitutes `onSubmit` only for one predecessor invocation, so
   zentui's `Symbol.for("pi-zentui.*")` factory and the prompt-stash instance
   wrapper remain in the chain. Esc follows the switcher rule above. Submit
   calls the manager steer path and clears the focused buffer only when
   accepted. Before invoking that predecessor, it resolves
   `app.message.dequeue` and `app.tools.expand` through pi-tui's live keybinding
   manager; the former is swallowed while the root queue is hidden and the
   latter toggles only the active viewer. The controller retains that flag per
   agent, so switching A → B starts/restores
   B independently and returning to A restores A. Exit restores the orchestrator
   draft and leaves Pi's main queue, expansion flag, and actions untouched.

`ui/method-patch-registry.ts` stores adapters under
`Symbol.for("choco-pi-subagents.method-patch-registry")`. Each wrapper records
its exact predecessor descriptor. Cleanup restores that descriptor only when
its own wrapper is still outermost; if another extension wrapped it later, the
focus behavior is deactivated and the newer wrapper is left untouched. The
conversation wrapper rechecks the editor root every render and moves only the
input adapter if another extension legitimately replaces the editor while focus
is active.

Restoration is ordered: set state to `orchestrator`; deactivate/restore editor
input; retain the viewer's per-agent expansion flag; restore pending and
document renderers; unsubscribe and dispose the focused viewer; clear the
`subagent-focus` indicator; request a forced render. This prevents a visible
orchestrator transcript or queue from briefly retaining subagent ownership. The
above-editor indicator renders nothing while FleetView is up — the switcher
already names the focused agent and its keys — and speaks only when the switcher
is off, where it is the sole signal focus is active and Esc is the exit.
FleetView keeps rendering its
rows while focus is active — it is the switcher — and keeps claiming ↑/↓, Enter,
`f` and Esc through `onTerminalInput` whenever list navigation is active, which
focusing leaves on. Its cursor is clamped to the focused record's row on every
refresh, and its roster keeps that record listed even after the finished-agent
linger window expires.

## Seam B — dismissible side-conversation overlay

`/btw <question>` launches an ordinary top-level `AgentRecord` with
`sideConversation: true`. Its record type is the internal `side-chat` agent
(`profile/agents/side-chat.md`), so records are named `side-chat`, `side-chat-2`,
...; without that file it falls back through `general-purpose`, the configured
fallback, `general`, then any caller-spawnable type. It is prefixed with
`[btw]` in FleetView and conversation views, carries no
`parentAgentId` (the package's representation of
orchestrator ownership), and sets `isBackground: true`, so `AgentManager` applies
the same `maxConcurrent` queue as every other root background agent. Its runtime
identity comes from the main agent rather than that record type.

### Context and capability profile

At launch, `captureMainSessionFork` clones the main session manager's active
branch into `SessionManager.inMemory()`. Pi 0.84.2 has native persisted fork APIs
but exposes the extension's current manager as read-only and has no non-mutating
in-memory fork operation, so the clone replays typed branch entries through
public `SessionManager` append APIs. Messages, tool calls/results, compactions,
branch summaries, custom messages, model changes and ordering remain model
context rather than becoming a text digest. The BTW question is sent unchanged;
ordinary `Agent(... inherit_context: true)` callers keep the existing
`buildParentContext(ctx)` preamble behavior.

The fork also captures the main model, thinking level and effective system
prompt. The runner uses those values instead of the selected subagent type's
runtime identity, then adds only the read-only BTW instruction block. No
main-model turn is created and no side answer is injected as a main-session
message, unless the user asks the side conversation to pass something on.

Side conversations set the internal `readOnly` spawn option. The runner:

- admits only `read`, `grep`, `find`, and `ls` built-ins;
- loads no extensions and injects no nested delegation tools, but keeps the
  `agent_message` and `subagent_tree` tools every child gets;
- keeps configured skills available as instructions;
- adds an explicit read-only side-conversation block to the child system prompt.
  It names the agent, says it is not `/root` (the inherited prompt and history
  suggest otherwise), and allows `agent_message` only for a relay the user asks
  for.

`agent-message.ts` marks every message a side conversation sends with
`origin="user_side_conversation"`, taken from the sender record rather than from
tool input. `profile/SYSTEM.md` tells the recipient to treat such a message as
the user's request for ordinary work, never as approval for an action that needs
one. The marker names the sender; it does not prove the user typed those words.

`spawnTopLevel` copies only the caller-settable spawn options, which exclude
`sideConversation` and `readOnly`, so RPC and global registry callers cannot
forge the marker to suppress ordinary result delivery. The spawn RPC also
validates its wire options against a fixed schema and refuses a mistyped field.
The `/btw` controller calls the manager directly after resolving the type, so
the internal `side-chat` type never passes caller dispatch.

### Overlay lifecycle

`ui/side-conversation.ts::SideConversationController` waits for
`onSessionCreated`, then opens the existing `ConversationViewer` through
`ctx.ui.custom(..., { overlay: true })`. The viewer renders a `[btw]` tag and
uses its inline composer in `reply` mode. During an active run, submit routes to
`AgentManager.steer`. After settlement, submit calls background
`AgentManager.resume`, preserving the same child session and read-only tool
registry. Only one BTW overlay is shown at a time; multiple side records may run
concurrently.

`Esc` or `q` closes only the overlay. It does not call `AgentManager.abort`, so
the record keeps running or remains completed and reopenable. Dismissal also
cancels automatic presentation for that run: completion never steals focus.
When a dismissed side conversation settles, the manager completion callback
uses `ctx.ui.notify` and does not call `pi.sendMessage`, so no follow-up turn or
main transcript message is produced. `/btw` with no question lists current side
records and reopens the selected one.

BTW history is session-scoped and deliberately non-persistent. The fork uses an
in-memory session manager regardless of `rememberAgents`; manager records are
cleared on session start or switch. After a restart `/btw` therefore starts from
an empty list, with no durable record index or side-session transcript to
restore.

FleetView includes side conversations as normal root agents, prefixes their row
with `[btw]`, and delegates Enter to the side controller's replyable overlay.
Its existing `f` path and the overlay's `f focus` callback both feed the same
`FocusedAgentController` used for ordinary subagents. Session switch dismisses
the overlay before focus restoration; shutdown disposes it before manager
cleanup.

## Seam C — dynamic workflow fan-out

The root extension registers four workflow tools beside `Agent`:
`workflow_run`, `workflow_update`, `get_workflow_result` and `workflow_cancel`.
Child sessions return before registering root extension tools. They always get
`agent_message` and the scoped read-only `subagent_tree`; below the depth cap,
eligible agents also receive the scoped `Agent`, `get_subagent_result` and
`stop_subagent` set. A
workflow step therefore cannot launch another workflow; the existing child-
session/depth boundary remains the privilege boundary.

### Definition and validation

`workflow.ts::WorkflowDefinitionSchema` is the single JSON/pi-schema definition.
A definition has a name, an optional `dynamic` flag and one or more steps. Each
step has `id`, `subagent_type`, `prompt`, optional `needs`, `model`, `thinking`,
`max_turns`, `timeout_ms`, `isolation`, and `continue_on_error`. Launch and every
runtime update validate:

- structural schema and duplicate ids;
- enabled agent types, without the ordinary Agent fallback;
- unknown dependencies and cycles;
- `{{steps.<id>.output}}` references, which must name a transitive upstream
  dependency. Only the `output` field is available.

A static example:

```json
{
  "name": "inspect then implement",
  "steps": [
    { "id": "inspect", "subagent_type": "Explore", "prompt": "Find the cause." },
    {
      "id": "build",
      "subagent_type": "implementer",
      "needs": ["inspect"],
      "prompt": "Implement from this evidence:\n{{steps.inspect.output}}",
      "max_turns": 20
    }
  ]
}
```

### Scheduler and dynamic updates

`WorkflowManager` owns aggregate runs; each run has a pure DAG controller and a
`WorkflowStepRunner`. The controller starts definition-order ready steps up to
the manager's `maxConcurrent` snapshot. The production runner then uses normal
`AgentManager.spawn`, so workflow work also shares the live global pool with
ordinary agents. A step starts only after all `needs` are terminal. Independent
steps fan out and completion pumps newly ready dependents.

Failure is fail-fast unless the failed step sets `continue_on_error: true`.
Fail-fast marks pending steps skipped and aborts running siblings. A continued
failure permits dependents to run and makes the aggregate
`completed_with_errors`. `workflow_cancel` marks pending steps cancelled and
aborts running agent records.

A caller can replace only pending steps or add new steps atomically through
`workflow_update`; the combined graph is revalidated before mutation. A static
workflow may be updated while work remains. A definition with `dynamic: true`
stays `waiting` when idle so the orchestrator can inspect a completed result,
add result-dependent steps, and finally seal the graph with
`workflow_update({ finish: true })`. `get_workflow_result({ wait: true })`
blocks while an open workflow has running steps, then returns when it becomes
idle; the result's `sealed` field distinguishes an updateable idle graph from a
sealed run that will settle normally.

### Result passing, limits and delivery

Every final step output is captured in the aggregate. Prompt rendering replaces
an upstream reference immediately before launch. Each reference contributes at
most 32,000 characters including its truncation marker; repeated references are
bounded independently. `get_workflow_result` returns workflow status plus every
step's status, agent id, output, error and timestamps.

Each step resolves model, thinking, isolation and turn limits through the same
agent-frontmatter/caller precedence as `Agent`. Omitting `max_turns` inherits the
agent/package default. Omitting `timeout_ms` preserves the package's no
wall-clock-timeout behavior; setting it aborts that step at the given duration.

Workflow steps are ordinary top-level agent records tagged with `workflowId`
and `workflowStepId`, using the step id as their alias (`@<step>`, with nested
children under a step automatically scoped to `@<step>-<words>` when named or
`@<step>-<1-based-index>` when unnamed). FleetView prefixes aliased steps `[wf]`
without repeating the step id (falling back to `[wf:<step>]` if unaliased); Enter and fullscreen
focus continue to operate on the underlying session. Static workflows suppress
individual result nudges and send one aggregate completion notification.
Dynamic workflows relay step completion notifications while open, allowing the
orchestrator to choose the next update, and send the aggregate notification
once sealed and settled. Settled aggregate records remain available for repeat
result reads for 10 minutes; a 60-second cleanup timer then removes the workflow
and its consumed marker together.

## Seam D — unified fleet panel

FleetPanel owns the single `aboveEditor` widget, timer, and terminal-input
listener. It takes keys only while Pi's editor has focus and is empty. The root `Symbol.for("pi-subagents:manager")` entry exposes
`registerShellSection(provider)`, buffering a provider registered before panel
construction and applying it when FleetPanel becomes live. Superseding a provider
unsubscribes the old one; each registration's `unregister()` is idempotent and a
superseded registration cannot clear the current provider.

The panel roster combines `main`, agent rows, and optional shell rows. FleetView
enables only the agent section, so shell rows remain when it is off.
`hasAgentRows()` gates focused-mode Esc ownership. Agent rows switch focus with
↑/↓ and expose focus/view/stop actions; shell rows open the two-pane viewer with
Enter and use `x` for administrative stop. Root-first registry ownership and
identity-checked cleanup remain unchanged, so child activation cannot replace or
clear the root registry entry.

## Seam E — durable revival

The root activation that owns the manager registry, in a saved session outside
print and JSON modes, installs a journal sink in `session_start`. From then on
the manager's single status choke point (`transition()`) appends a hidden
`subagent-journal` custom entry to the root session file for every state change,
result read and usage-wait update. Entries are coalesced per record in one
microtask; `flushJournal()` writes them synchronously at shutdown. Each entry is
stamped with the root session id, so a fork or clone that copies the file never
acts on the original's agents. Workflow steps and the agents they start are
journaled with their workflow and step ids; `/btw` answers are not journaled.

`session_shutdown` (quit, reload, new, resume, fork) suspends instead of
stopping: running and queued records are journaled as `interrupted` and parked
ones as `waiting_for_reset`, both with `suspended: true`, before the runs are
aborted with cancellation cause `"suspend"`. That cause skips worktree cleanup,
terminal publication, completion notifications and further journal writes, and
the handler waits at most 10 s for runs to settle and release their session-file
claims. `session_before_switch` does not suspend, because another extension can
still cancel the switch.

`session_start` reduces `getEntries()` (the whole file, not the current branch),
loads every saved agent as dormant, and starts revival on a short timer after the
handler returns. A suspended agent revives under the same id and handle from its
saved child session file with an interruption prompt; an agent found
`running`/`queued` without the suspended mark ended in a crash and revives at
most twice in a row before it is saved as an error. Parents revive before their
nested children. Parked waits are re-armed and retry the usage-limit policy
lookup for about 30 s, because the policy extension's `session_start` may run
after this one. Dormant agents answer `Agent` `resume`, `get_subagent_result`,
`stop_subagent` and `@handle`.

Workflows keep their own `subagents:workflow-journal` entries: the validated
definition, every step state change with its agent id and capped output, a
cancel request, the settle status, a `/stop` epoch, a resume marker and the
completion notice. `session_start` loads every saved workflow as a read-only
result. On shutdown the workflow manager detaches its controllers before the
step agents are suspended, so neither records a stop. After the revival delay, a
workflow that has neither settled, been cancelled nor been stopped is rebuilt
under its original id: finished steps keep their outputs, a step with a saved
agent continues on that agent (live resume or dormant resume, then its own
descendants revive), and the rest run normally. Agents a workflow owns never
revive on their own; their workflow continues them. A completion notice lost
in the restart is delivered once.

While the user's `/stop` is in effect nothing revives or resumes on its own. A
session-wide `/stop` records its epoch on every stopped agent and workflow.
`/resume-work` emits `choco-pi:stop-control/v1/resume` with that epoch; this
package answers with the counts it will resume and then continues exactly
those agents and workflows, plus any restart-interrupted work the stop held
back, with a prompt that names the stop. It first waits for the stopped runs to
wind down, at most `USER_STOP_SETTLE_TIMEOUT_MS`; anything it announced but
cannot resume is reported by name. Another `/stop` during that wait moves the
unresumed agents and workflows to its own epoch, so the next `/resume-work`
continues them. If the session reloads during the wait, startup revival continues
the work stopped at the epoch that was just reopened. A single-agent stop,
`stop_subagent` and `workflow_cancel` stay final; `workflow_cancel` on a workflow
that `/stop` stopped journals an abandon event that clears its epoch.

`tests/e2e-revival/run.ts` drives a real Pi 1.0.4 in RPC mode with a scripted
faux provider through reload, SIGTERM restart, `kill -9` restart, a parked wait
across restart, and a fork.

## Invariants a later phase should not casually break

- The factory registers nothing; first bound `session_start` does. A subagent
  session must stay silent on the RPC channels.
- `Symbol.for("pi-subagents:manager")` is claimed by the first activation and
  released only by the owning one, identity-checked. Child activations must
  leave it alone.
- Every source file is erasable-syntax-only (no enums, namespaces, decorators or
  constructor parameter properties). Relative imports use explicit `.ts`
  extensions. Both are what let `node --test` import this package directly; new
  code must keep them true.
- Nested agent records stay hidden from top-level lifecycle events, prompt
  mentions and the agent UI, but are addressable by path through `agent_message`;
  they are stopped when the parent ends.
- A run that never started fails the tool call; a run that started and failed
  settles on its record. Do not collapse the two.
- Only the root activation that owns the manager registry writes
  `subagent-journal` entries and revives agents. Child activations never do.
- Suspension is not a stop. A record suspended at shutdown gets no terminal
  status, completion notification or worktree cleanup, and its suspended entry
  must stay the latest one for that agent.

### Scratch directory lineage

A child never owns a scratch directory. `runAgent` registers the child session id with the
lineage root (`profile/extensions/lib/scratch-path.ts`), prints `Scratch directory: <dir>` in the
child prompt and records a `choco-pi:scratch` entry. A revived or resumed child, or a root that
forks or resumes under a new id, is told the previous directory once. This is warn mode:
nothing is denied, moved or deleted, and command contents are not inspected.
