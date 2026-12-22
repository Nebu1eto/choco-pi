# choco-pi-subagents

Claude Code-style autonomous sub-agents for pi. This is choco-pi's in-tree fork
of [`@tintinweb/pi-subagents`](https://github.com/tintinweb/pi-subagents)
`0.17.1`, loaded from TypeScript source as a local pi package.

- Provenance, the full list of what changed and why, and how to re-sync with
  upstream: [`VENDORED.md`](./VENDORED.md).
- Module map and the attachment points for the choco-pi phases built on top of
  this core: [`ARCHITECTURE.md`](./ARCHITECTURE.md).
- Upstream's feature manual (agent frontmatter reference, settings, the
  `/agents` menu tour) lives in the upstream repository and describes the
  shared base only. This fork adds and changes behavior (workflows, usage-limit
  handling, run budgets, focus mode, and more); `VENDORED.md` is authoritative
  where they differ.

## What it provides

The `Agent` tool (foreground, `run_in_background`, and `resume`),
`get_subagent_result`, `stop_subagent`, `agent_message` (a subagent may block on
a QUESTION with `wait_for_reply` until the recipient answers with `reply_to`),
`subagent_limits`, `set_subagent_fast_mode`, `set_subagent_daybreak`, the
read-only `subagent_tree` (every child also gets one scoped to its own root
session, marking itself `<- you`) and root-only `get_subagent_status` views of every
record including nested descendants (they never consume results), the
`workflow_run`, `workflow_update`, `get_workflow_result`, and `workflow_cancel`
workflow tools, `@handle` prompt mentions, the `/agents` command tree, the
unified above-editor fleet panel, the live conversation overlay, fullscreen
subagent focus, `isolation: "worktree"`, cron/interval scheduling, opt-in nested
delegation, and cross-extension RPC.

Role model frontmatter (fork semantics; see `VENDORED.md`):

| Key                                  | Meaning                                                                               |
| ------------------------------------ | ------------------------------------------------------------------------------------- |
| `model`                              | Default `provider/modelId`; a caller's `model` overrides it unless `model_locked`.    |
| `thinking`                           | Default thinking level; a caller's `thinking` overrides it unless `model_locked`.     |
| `model_locked`                       | `true` pins `model` and `thinking`; caller values are ignored and the result says so. |
| `default_model` / `default_thinking` | Deprecated aliases for `model` / `thinking`; loading warns once.                      |

With `requireExplicitModel` (default `true` in the bundled `subagents.json`), a fresh `Agent`
spawn must pass both `model` and `thinking` or it is refused with the role's
declared values. Each spawn result and completion notification states the model,
its source (`caller`, `default`, `pin`, `inherit`), the thinking level, and the
definition file.

Run limits: `max_turns` applies to fresh and resumed runs, and a run with a token
budget is steered to conclude before the hard stop. An agent that tries to finish
while agents it owns are still running, queued, or waiting for a usage-limit reset
gets one corrective steer; a second attempt fails with a `pendingDependents`
snapshot. Nested delegations render with the same result cards as root ones.

Durable revival: subagents survive `/reload`, quit and restart, a crash, and a
session switch. Every state change is saved as a hidden `subagent-journal` entry
in the main session file. At shutdown, running, queued and usage-limit-parked
agents are saved as interrupted and stopped. When the session starts again
(startup, `/reload`, or `/resume` back to it) they continue in the background
under the same id from their saved conversation, after a notice that the last
tool call may have partly run; a parked agent's wait is re-armed. After an
unexpected exit (crash, `kill -9`, closed terminal) an agent is revived at most
twice in a row, then saved as an error that must be resumed by hand. Explicitly
stopped agents, workflow steps and `/btw` answers never revive, and a fork or
clone never revives the original session's agents. Agents that have left memory
stay reachable: `Agent` with `resume` (optionally with `model`),
`get_subagent_result`, `stop_subagent` and `@handle` work on them. Print and
JSON modes and unsaved sessions keep the old stop-at-shutdown behavior. Nested
sessions are now saved to disk like top-level ones, so they appear in `/resume`;
an agent with `persist_session: false` cannot be revived.

In the fleet panel, the selection is the focus: ↑/↓ onto a subagent row focuses it in
Pi's main conversation area, and moving back onto `main` restores the
orchestrator conversation and prompt unchanged. The switcher stays visible while
an agent is focused, so `main` and every other agent are always one arrow key
away; Esc only leaves list navigation and never unfocuses. Enter does not open
the modal viewer for an ordinary agent — the row is already focused in the main
area, so it would duplicate what is on screen — and simply ends navigation. A
`/btw` row is the exception: side conversations never take focus, so Enter opens
their dismissible overlay. A mouse click on a row selects it exactly as the
arrow keys would, and a double click is Enter on that row, which opens a
shell's output. The main prompt steers whichever agent is focused.
The focused view streams the child's text and tool progress, renders its custom
messages, and has its own thinking toggle, seeded from the host setting each
time focus opens.

## Wiring

The profile installer lists the package by absolute path in the agent
directory's `settings.json`:

```json
{
  "packages": ["/path/to/choco-pi/packages/choco-pi-subagents"]
}
```

This entry replaces
`npm:@tintinweb/pi-subagents@<version>`; running both at once is not supported —
they claim the same manager registry slot and register the same tool names.

## Settings

Settings are global only. Values resolve in three layers, later wins:

1. code defaults;
2. the bundled defaults at `<agentDir>/subagents.json`, which the profile
   installer links to `profile/subagents.json` (read-only, never migrated);
3. `chocoPi.subagents` in `<agentDir>/settings.json`, written by
   `/agents → Settings` and `/preferences` through the shared settings store.
   A change writes only the field you changed, into the section as it is on
   disk, so concurrent edits to other fields survive; a value equal to the
   bundled default removes the field instead. Each field is validated on its
   own: an invalid value is ignored with a warning and its siblings still apply.

A regular `<agentDir>/subagents.json` that differs from the bundled defaults
holds user values from before this layout: on activation it is copied into
`chocoPi.subagents` once and renamed to `subagents.json.migrated`. An existing
`chocoPi.subagents` section is never overwritten. Invalid values and unknown
keys are not carried over, and a warning names them. If the rename fails, the
copied section still applies and a warning names the file to remove.

A project `.pi/subagents.json` is no longer read; a one-time notice says so. It
counts as shown only once a live session displays it, so a session that ends
first leaves it for the next one. Project agent definitions in
`.pi/agents/*.md` are unchanged.

## Worktree isolation

With `isolation: "worktree"`, a subagent works in a Git worktree created in the
system temporary folder as `pi-agent-<id>-<suffix>`. When the run ends:

- without changes, the worktree is removed;
- with changes, they are committed as `pi-agent: <description>` on the branch
  `pi-agent-<id>`, and the worktree is removed. The commit is unsigned and made
  with `--no-verify`;
- files that Git ignores are not saved and are deleted with the worktree;
- if saving fails, or removing the worktree would lose work (for example a nested
  repository created there), the worktree is kept, and the result and the
  completion notification give its path and the Git error;
- if the run was cancelled, the worktree is kept with nothing committed.

A kept worktree is never removed automatically. Commit or copy what you need soon,
because the operating system may clean its temporary folder, then run
`git worktree remove --force <path>`.

Background shells that a subagent started keep running after it stops. They end
when its record is removed, about ten minutes after it finished, or when the
session ends.

## Scheduling and daylight saving time

Cron jobs run in the host's local time zone (croner 11). Around DST changes:

- a fixed-time job whose time falls in the spring-forward gap runs at the first
  valid time after it (`0 30 2 * * *` in New York runs at 03:00 on that day);
- an interval-style expression such as `0 */30 * * * *` runs in both
  occurrences of the repeated fall-back hour;
- a fixed-time job inside the repeated hour runs once, in the first occurrence.

Interval (`5m`) and one-shot (`+10m`, ISO) schedules use elapsed time and are
not affected. `tests/schedule-dst.test.ts` pins this behavior.

Intervals, one-shot delays, `timeout_ms`, `idle_timeout_ms`, and workflow step
timeouts can span months; `30d`, for example, runs every 30 days.

## Layout

```
src/                  TypeScript source; src/index.ts is the extension entry
node_modules/         runtime deps (croner, nanoid) from the root pnpm-lock.yaml; typebox (bridge only) and pi-schema are host-provided
tsconfig.json         package-local typecheck config
CHANGELOG.upstream.md upstream history, for provenance only
```

There is no build step and no `dist/`. Pi loads `src/index.ts` through jiti.

## Local checks

```bash
# typecheck against the @earendil-works 1.0.4 types in the repo root
cd packages/choco-pi-subagents && ../../node_modules/.bin/tsrs --noEmit

# back to the repository root for the commands below
cd ../..

# focused transcript/editor takeover regression
pnpm test packages/choco-pi-subagents/tests/focus-mode.test.ts

# the repository's regression test for the fixed role system
pnpm test tests/subagent-config.test.ts

# opt-in real Pi 1.0.4 check of durable revival (scripted faux model, no credit spent)
node packages/choco-pi-subagents/tests/e2e-revival/run.ts --scenario S1,S2,S3,S4,S5
```

Run test files with `pnpm test <file>`, not `node --test <file>`: only the runner
gives each file a temporary home and profile.

Every source file is erasable-syntax-only and every relative import carries an
explicit `.ts` extension, so `node` can load any module directly without a
loader flag. Keep both properties: they are what the test above depends on.

## License

MIT, inherited from upstream. See [`LICENSE`](./LICENSE).
