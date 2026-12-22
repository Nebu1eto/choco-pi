# choco-pi-shells

First-party managed background processes with bounded, in-memory output buffers.
The `shell_start` tool retains its originating `toolCallId` while the shell record
is retained; it does not change the tool-result or persisted-entry format.

The manager captures the process's own stdout and stderr; `shell_read` and the
Shells viewer (which shows the state line, the command, and both streams) read
those buffers. A command that redirects its output to a file therefore shows
"(no output)" in the viewer; the tool description tells the agent to leave the
streams unredirected and use `| tee` when a file copy is also wanted.

## Lifecycle events

Each activation emits `pi.events` notifications only for its owning session:

- `shells:started`: the manager starts a shell record.
- `shells:exited`: the process exits or the manager reports a failed start.
- `shells:stopped`: a requested stop completes; no duplicate `exited` event follows.
- `shells:lost`: a root session is replaced by a new, resumed, or forked session
  while its shells are still running. Reload does not emit `lost`.

Every event has the same flat payload: `id`, `name`, `command`, `cwd`, `pid`,
`exitCode`, `startedAt`, `finishedAt`, `toolCallId`, and `tailPath`. Missing values
are explicit `null`; a failed spawn has no process exit code. `tailPath` is always
`null` because output is buffered in memory, not written to a transcript file.

The host bridge validates and mirrors these events using the shell schema in
[`docs/waku-integration.md`](../../../docs/waku-integration.md). Its runtime
adapter reads `globalThis[Symbol.for("choco-pi-shells:manager")]`, including
`list`, `read`, `stop`, and `toolCallIdOf`. The registry is removed synchronously
when the owning root quits; delivery of shutdown-time events is best-effort.

## Background work

The root activation registers a `shells` participant in the shared background-work
registry (`@choco-pi/shared/background-work`). For a root session it reports each
running shell that session started as a `shell` item (`id` is the shell id, `label`
the shell name or a shortened command, `startedAt` the start time) and each finished
shell whose completion notification is not yet delivered as a `notification` item.
Shells owned by child sessions never count for the root. The participant reads the
live manager slot, so a reloaded root keeps reporting adopted shells; the root
unregisters it on `quit`.

The owning activation emits `choco-pi:background-work/v1/changed` with
`{ rootSessionId }` whenever one of its shells starts, exits, or stops, and after a
completion notification is delivered.

## Long-running shell reminders

While a shell runs, the activation whose session owns it sends that session a
`shell-reminder` custom message at every multiple of the reminder interval since the
shell started (30, 60, 90 minutes by default). The message is delivered as a steer
and triggers a turn under the same `/stop` epoch rule as shell completions, so it
wakes an idle agent whether or not anyone is watching. Its content is a
`<shell-reminder>` JSON block with `shell_id`, `name`, `command`, `started_at`,
`elapsed_ms`, `elapsed`, and the last output lines of each stream (at most 20 lines
and 2,048 characters in total) with their `start_offset`, `next_offset`,
`end_offset`, and `dropped` cursors, followed by guidance to check progress, stop a
hung or unneeded shell with `shell_stop`, or leave an intentional service running.

Reminders stop when the shell exits or is stopped and when the activation shuts
down. A root that adopts the manager after a reload re-arms reminders for its
running shells from their original start time; a missed multiple is not replayed.
Set `CHOCO_PI_SHELL_REMINDER_INTERVAL_MS` to a positive integer number of
milliseconds to change the interval; any other value falls back to 30 minutes.

## Scratch environment

`shell_start` exports `PI_ROOT_SESSION_ID` and `PI_SCRATCH_DIR` (`/tmp/choco-pi/<root session id>/`) to the process, plus `PI_PREVIOUS_SCRATCH_DIR` after a fork or resume. A cwd under `/tmp` outside that directory still runs and adds a `warnings` array to the result.

## Manager ownership

The manager is a process singleton shared by root and child sessions. Only the
root activation whose manager still occupies the registry slot disposes it on
`quit`. A child session's shutdown, including the synthetic `quit` that subagents
emits, stops only that child's shells (`shells:stopped`) and leaves the manager
running for the root. The ended child's shell records then count towards the
completed-record limit (64) even if their completions were never delivered; for a
live session, a record is kept until its completion is delivered. Children are
recognised by the subagents child-context
marker or by the `pi-subagents:manager` registry's `isChildSessionId`.
