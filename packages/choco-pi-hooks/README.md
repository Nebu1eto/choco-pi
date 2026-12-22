# choco-pi-hooks

`choco-pi-hooks` is a Claude Code hook compatibility engine and Pi extension. It reads hook blocks in increasing precedence from:

- Claude fallback: `~/.claude/settings.json`, `<project>/.claude/settings.json`, `<project>/.claude/settings.local.json`
- Agent-shared: `~/.agents/settings.json`, `<project>/.agents/settings.json`, `<project>/.agents/settings.local.json`
- Pi preferred: `$PI_CODING_AGENT_DIR/settings.json`, `<project>/.pi/settings.json`, `<project>/.pi/settings.local.json`
- caller-provided managed, plugin, skill, agent, and session sources

The engine exports all 33 documented hook event names and supports command, HTTP, prompt, and agent handlers. The Pi extension supplies the model backend and bridges task, sub-agent, worktree, configuration, file, and session events. `mcp_tool` handlers still parse but fail with a message to use a command hook, because Pi's built-in MCP runs tools only inside tool calls. `PermissionRequest` and `PermissionDenied` are ignored because Pi has no permission subsystem.

## Project trust

Settings files under `<project>/.claude`, `.agents` and `.pi` can run commands, so they count only after the project is trusted. Until then their hooks, `allowedHttpHookUrls`, `httpHookAllowedEnvVars` and `disableAllHooks` are all ignored, in every mode. User and managed hooks always run.

A project is trusted when the Pi command was started with `--approve`, Pi's trust store has a saved decision for the folder or a parent, you allowed its hooks in this process, or `defaultProjectTrust` is `"always"` in the agent `settings.json`. `--no-approve`, a saved refusal, `"never"` and an unreadable trust store keep project hooks off. Pi reporting the project as trusted is not enough, because sessions created through Pi's SDK report that by default.

Without a decision, the terminal UI asks once at session start. It also asks after "Trust (this session only)" in Pi's own prompt, because Pi does not save that answer. Other modes skip the project files and name them in one notice. `/hooks` shows the current state; `/hooks trust` and `/hooks untrust` save a decision in Pi's trust store, which also covers the project's other Pi resources, and apply it to hooks at once. A session started with `--no-approve` keeps project hooks off until it is restarted.

A subagent follows the main session's decision inside the project, its Git worktrees and the worktrees made by its `WorktreeCreate` hooks. A more specific refusal wins: a folder you declined stays off, and so does its copy in a worktree. Declining a folder also stops project hooks in main sessions and subagents already running in it or in its subfolders, and in subagents running in its worktree copy, from their next hook event. A subagent never asks.

## Cancellation and file watching

Esc cancels the hooks of the running turn. A cancelled or timed-out command hook has its whole process group stopped with `SIGTERM`, then `SIGKILL` after two seconds. A tool call whose `PreToolUse` hooks were cancelled does not run. Tool-result hooks for an already interrupted call still run, for at most five seconds. Esc does not cancel asynchronous hooks (`async` or `asyncRewake`); they are cancelled when the session ends.

When Pi ends, hooks that are still running or were just stopped are killed at once with everything in their process group. A process that a normally finished hook left in the background, with its output redirected, is left alone and can outlive Pi.

On macOS and Linux, command hooks run without a controlling terminal, so `/dev/tty` does not work in them. Return `terminalSequence` output to send a sequence to the terminal.

On macOS and Windows the project is watched recursively. On Linux only the project folder itself, its settings folders and their `skills` trees, and the folders of paths returned in `watchPaths` are watched, so a `FileChanged` matcher there names files relative to the project folder.

A `FileChanged` matcher names files separated by `|`. A name with a folder, such as `sub/config.json`, is relative to the project folder on every platform. A bare name matches that file in the project folder, and on macOS and Windows also in its subfolders.

## Pi integration

The bundled extension maps Pi lifecycle events to their direct Claude Code equivalents:

- `session_start` → `SessionStart` (`new` arrives as `clear`), and again with `compact` after each compaction
- `input` → `UserPromptSubmit`, also for runs started by an idle custom message such as a subagent report
- `tool_call` → `PreToolUse`
- successful or failed `tool_result` → `PostToolUse` or `PostToolUseFailure`
- `turn_end` after tool calls → `PostToolBatch`
- `session_before_compact` / `session_compact` → `PreCompact` / `PostCompact`
- `model_select` → `PostModelSwitch`
- `agent_end` → `Stop`, or `SubagentStop` in a subagent session
- `before_agent_start` in a subagent session → `SubagentStart`
- `session_shutdown` → `SessionEnd`

A blocking `Stop` or `SubagentStop` reason, or their `additionalContext`, continues the session with a follow-up message. Both count against `CLAUDE_CODE_STOP_HOOK_BLOCK_CAP` (default 8), which resets on the next tool call or user input.

### Subagent sessions

Each subagent is a separate Pi session in the parent's process, but Claude Code runs a subagent's hooks as part of the parent session. Hook input from a subagent session therefore carries the top-level session's `session_id` and `transcript_path`, plus `agent_id`, `agent_type`, and the choco-pi field `root_session_id`. A subagent session fires tool, compaction, task, and instruction events, plus `SubagentStart` (whose `additionalContext` reaches the subagent) and `SubagentStop` (which can keep it working). It never fires `SessionStart`, `Setup`, `SessionEnd`, prompt, `Stop`, `StopFailure`, idle-notification, display, model-switch, working-directory, or file-watcher events, so session-scoped hooks such as session naming run once per user session.

`COMPATIBILITY.md` records every live binding and explicit host exclusion.

### Scratch-path warnings

For `write`, `edit`, `apply_patch` and `ast_grep_replace`, a destination under `/tmp` but outside `/tmp/choco-pi/<root session id>/` adds a warning to the tool result; the call still runs. To allow other temporary directories, list absolute paths under `scratchGrants` in a user-level settings file (`~/.claude/settings.json`, `~/.agents/settings.json` or `$PI_CODING_AGENT_DIR/settings.json`). Project settings are not read for this key. Command contents (`bash`, `exec_command`, `write_stdin`), browser, image and MCP tools are not inspected.

### Skill checks

The extension also warns, without blocking, when a step runs before the skill that governs it has been read in the current context. It is built in and needs no settings. The skills come from the session's loaded skill list, so a check applies only when that skill is installed:

- a `bash` or `exec_command` call that runs `git commit` before the `commit` skill was read;
- in a top-level session, the first `write`, `edit`, `apply_patch` or `ast_grep_replace` outside temporary directories before any of `task-inline`, `task` or `task-dynamic` was read. This warns once per context.

A skill counts as read when a `read` path, `bash` command or `exec_command` command names its `SKILL.md`, or when `/skill:<name>` expanded it into the prompt. Compaction forgets every read. A warning from a Code Mode call is attached to the top-level `exec` result, because nested results reach only the calling script.

### Navigation hints

The extension adds a one-time advisory hint, never a block, when source code is navigated by text where a semantic tool would serve better. Source files end in `.ts`, `.tsx`, `.js`, `.jsx`, `.py`, `.rs`, `.go`, `.java`, `.c`, `.cpp` or `.h`:

- a second `read` with an `offset` on the same source file suggests `ast_grep_outline`, `read_symbol` and `read_enclosing`;
- a `bash` or `exec_command` `rg`/`grep` that targets source files by extension or `--type` suggests `symbol_search` and `ast_grep_search`.

A hint names only the suggested tools the session has selected, and is skipped when it has none. Each kind fires at most once per session; compaction does not re-arm it. Like skill checks, a hint from a Code Mode call is attached to the top-level `exec` result.

## Public API

```ts
import { HookEngine, loadHookSources } from "@choco-pi/hooks";

const { sources } = loadHookSources({ cwd: process.cwd(), projectTrusted: false });
const hooks = new HookEngine(sources, {
  model: async (handler, input, signal) => /* run prompt or agent evaluator */,
});

const result = await hooks.run({
  session_id: "...",
  transcript_path: "...",
  cwd: process.cwd(),
  hook_event_name: "PreToolUse",
  tool_name: "Bash",
  tool_input: { command: "npm test" },
});
```

`result` contains the merged decision, context, rewritten input or output, messages, and every individual handler result. Matching handlers run concurrently. Pre-tool decisions use Claude Code’s `deny > defer > ask > allow` precedence.

## Development

```sh
pnpm --dir packages/choco-pi-hooks test
pnpm --dir packages/choco-pi-hooks typecheck
```
