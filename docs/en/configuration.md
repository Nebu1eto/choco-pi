# Configuration and customization

[한국어](../ko/configuration.md)

This page lists the files that configure choco-pi, shows a complete global `settings.json`, and covers choco-pi extension settings, the advisor, hooks and project trust, automatic code checks, Pi's built-in extensions, and MCP servers. In a standalone install, every path under `~/.pi/agent` is under `~/.choco-pi/agent` instead ([details](installation.md#separation-from-pi)).

| File or directory                                                                                                                                          | Purpose                                                                                                                                                  |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Global `~/.pi/agent/settings.json`; the checkout ships no `.pi/settings.json`                                                                              | Loaded packages, theme, TUI mode, per-model thinking levels, compaction, and [choco-pi extension settings](#choco-pi-extension-settings) under `chocoPi` |
| [`profile/SYSTEM.md`](../../profile/SYSTEM.md)                                                                                                             | Profile-wide agent behavior and authority rules                                                                                                          |
| [`profile/model-guidance.md`](../../profile/model-guidance.md)                                                                                             | Model routing and model-specific policy                                                                                                                  |
| [`profile/writing-policy.md`](../../profile/writing-policy.md) and [`profile/review-policy.md`](../../profile/review-policy.md)                            | Response prose and review policy                                                                                                                         |
| [`AGENTS.md`](../../AGENTS.md) and a [package example](../../packages/choco-pi-subagents/AGENTS.md)                                                        | Root and path-scoped repository rules                                                                                                                    |
| [`profile/agents`](../../profile/agents), [`profile/skills`](../../profile/skills), and [`profile/prompts`](../../profile/prompts)                         | Agent roles, workflow skills, and slash-command prompts                                                                                                  |
| [`profile/subagents.json`](../../profile/subagents.json)                                                                                                   | Bundled subagent defaults for concurrency, depth, fleet view, and worktree isolation; your own values go in `chocoPi.subagents`                          |
| [`profile/choco-pi-codex.json`](../../profile/choco-pi-codex.json)                                                                                         | Default Code Mode, Codex tools, notebook, and compaction settings, seeded into `chocoPi.codex`                                                           |
| [`profile/zentui.json`](../../profile/zentui.json)                                                                                                         | Default TUI colors, components, and icons, seeded into `chocoPi.ui`                                                                                      |
| [`profile/models.json`](../../profile/models.json) and [`profile/keybindings.json`](../../profile/keybindings.json)                                        | Provider model overrides and key bindings                                                                                                                |
| [`apex-provider.json`](../../profile/extensions/apex-provider.json)                                                                                        | Callstack Apex provider discovery defaults                                                                                                               |
| [`review.json`](../../profile/extensions/review.json)                                                                                                      | Local review interface configuration                                                                                                                     |
| `~/.pi/agent/mcp.json` (standalone: `~/.choco-pi/agent/mcp.json`), based on [`profile/mcp.example.json`](../../profile/mcp.example.json)                   | Untracked MCP server configuration in Pi's built-in format                                                                                               |
| Each package's [`AGENTS.md`](../../packages/choco-pi-agent-browser/AGENTS.md) and [`VENDORED.md`](../../packages/choco-pi-agent-browser/VENDORED.md) files | Package policy and recorded differences from upstream                                                                                                    |

`npm run install:profile` (`choco-pi self setup` for the standalone command) links the policy files, `subagents.json`, `models.json`, `keybindings.json`, the agent definitions, and the two extension JSON files (`extensions/apex-provider.json` and `extensions/review.json`) into `~/.pi/agent`. The linked `subagents.json` holds the bundled subagent defaults; `chocoPi.subagents` overrides them. When `chocoPi.codex` or `chocoPi.ui` is missing, the installer seeds it from `choco-pi-codex.json` or `zentui.json` and removes the links that older installs created; if you still have your own `choco-pi-codex.json` or `choco-pi-ui.json`, it leaves that file for the extension to migrate. It also moves an existing `~/.pi/agent/extensions/background-compaction.json` into `chocoPi.backgroundCompaction`: it derives the backend switches again from the OpenAI and Anthropic compaction modes, and keeps `enabled` and the other keys. It does not create the section if the file is missing.

Since Pi 1.0.3, `Home`/`End` move the editor cursor. Use `Ctrl+Home`/`Ctrl+End` to jump to the top or bottom of the transcript.

## Example global settings

`npm run install:profile` rewrites `~/.pi/agent/settings.json` and keeps the keys it does not manage; `choco-pi self setup` runs the same installer on `~/.choco-pi/agent/settings.json`. Because the checkout ships no `.pi/settings.json`, the profile policy comes from this global file itself: its `packages` entries under the checkout's `packages` directory, and its `extensions` built-in policy.

When the file lists no bundled packages, the installer starts from the profile defaults in `scripts/install-profile.ts`. These include per-model thinking levels (`modelThinkingLevels`) and, for the profile installed into Pi, the maintainer's model scope (`enabledModels`). The standalone `choco-pi self setup` writes no `enabledModels` scope ([why](installation.md#first-run-settings)). A first install keeps an `enabledModels` you already set, and merges the default thinking levels under yours, so your entries win. Each run:

- Writes `packages`, `skills`, and `prompts` as absolute checkout paths, and gives `extensions` the [built-in policy](#built-in-extensions) as well. Entries you added are kept after the choco-pi entries, except packages that a bundled package supersedes. An entry in object form, such as `{ "source": "/path/to/package", "skills": [] }`, keeps its filters, for bundled packages too.
- Keeps `theme`, `tuiMode`, `fullscreenExitOutput`, `fuzzyFileMentions`, `compaction`, and `modelThinkingLevels` as they are set in the global file. Change them there or through `/preferences`.
- Leaves the remaining keys alone. Set them yourself or through `/preferences`.

If a checkout adds a `.pi/settings.json`, that file takes precedence: the installer and `/check` read it instead, copy its `theme`, `tuiMode`, `fullscreenExitOutput`, `fuzzyFileMentions`, and `compaction` over the global values, and merge its `modelThinkingLevels` under your global entries.

A complete global file looks like this. Replace `/path/to/choco-pi` with your checkout path, or, for the standalone command, with the absolute path of `~/.choco-pi/app`. The `defaultModel`, `modelThinkingLevels`, and `enabledModels` values are the maintainer's current settings. Never put secrets in this file.

```json
{
  "packages": [
    "/path/to/choco-pi/packages/choco-pi-web-search",
    "/path/to/choco-pi/packages/choco-pi-provider-synthetic",
    "/path/to/choco-pi/packages/choco-pi-ui",
    "/path/to/choco-pi/packages/choco-pi-shells",
    "/path/to/choco-pi/packages/choco-pi-hooks",
    "/path/to/choco-pi/packages/choco-pi-subagents",
    "/path/to/choco-pi/packages/choco-pi-advisor",
    "/path/to/choco-pi/packages/choco-pi-goal",
    "/path/to/choco-pi/packages/choco-pi-mcp",
    "/path/to/choco-pi/packages/choco-pi-lsp",
    "/path/to/choco-pi/packages/choco-pi-compaction",
    "/path/to/choco-pi/packages/choco-pi-codex",
    "/path/to/choco-pi/packages/choco-pi-code-mode",
    "/path/to/choco-pi/packages/choco-pi-agents-md",
    "/path/to/choco-pi/packages/choco-pi-agent-browser",
    "/path/to/choco-pi/packages/choco-pi-computer-use",
    "/path/to/choco-pi/packages/choco-pi-editor-context"
  ],
  "extensions": [
    "/path/to/choco-pi/profile/extensions",
    "-builtin:codemode",
    "-builtin:tool-search"
  ],
  "skills": ["/path/to/choco-pi/profile/skills"],
  "prompts": ["/path/to/choco-pi/profile/prompts"],

  "theme": "nord-dark",
  "tuiMode": "fullscreen",
  "fullscreenExitOutput": "resume-hint",
  "fuzzyFileMentions": true,
  "modelThinkingLevels": {
    "anthropic/claude-fable-5": "high",
    "anthropic/claude-opus-5": "medium",
    "anthropic/claude-opus-4-6": "high",
    "anthropic/claude-sonnet-5": "xhigh",
    "openai/gpt-6-astra": "low",
    "openai-codex/gpt-6-astra": "low",
    "openai/gpt-5.6-sol": "low",
    "openai-codex/gpt-5.6-sol": "low",
    "openai/gpt-daybreak-blue-latest": "high",
    "openai/gpt-5.6-terra": "high",
    "openai-codex/gpt-5.6-terra": "high",
    "openai/gpt-5.6-luna": "xhigh",
    "openai-codex/gpt-5.6-luna": "xhigh",
    "synthetic/hf:moonshotai/Kimi-K3": "high",
    "anthropic/claude-fable-5-1": "low",
    "anthropic/claude-opus-5-5": "medium",
    "anthropic/claude-sonnet-5-5": "medium",
    "anthropic/claude-haiku-5-5": "medium",
    "openai/gpt-6-sol": "low",
    "openai-codex/gpt-6-sol": "low",
    "openai/gpt-6.1-sol": "low",
    "openai-codex/gpt-6.1-sol": "low",
    "openai/gpt-6.1-terra": "high",
    "openai-codex/gpt-6.1-terra": "high",
    "openai/gpt-6-luna": "high",
    "openai-codex/gpt-6-luna": "high",
    "synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash": "low",
    "synthetic/hf:zai-org/GLM-5.3": "high",
    "synthetic/hf:zai-org/GLM-5.3-Flash": "high",
    "anthropic/claude-mythos-5-1": "low",
    "anthropic/claude-fable-5-2": "high",
    "anthropic/claude-mythos-5-2": "high",
    "synthetic/hf:moonshotai/Kimi-K3.1-Pro": "high",
    "synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1214": "high"
  },
  "compaction": {
    "enabled": true,
    "reserveTokens": 16384,
    "keepRecentTokens": 20000
  },

  "defaultProvider": "anthropic",
  "defaultModel": "claude-opus-5-5",
  "defaultThinkingLevel": "low",
  "enabledModels": [
    "anthropic/claude-mythos-5-2",
    "anthropic/claude-fable-5-2",
    "anthropic/claude-mythos-5-1",
    "anthropic/claude-fable-5-1",
    "anthropic/claude-opus-5-5",
    "anthropic/claude-opus-4-6",
    "anthropic/claude-sonnet-5-5",
    "anthropic/claude-haiku-5-5",
    "openai-codex/gpt-6-astra",
    "openai-codex/gpt-6.1-sol",
    "openai-codex/gpt-6.1-terra",
    "openai-codex/gpt-6-sol",
    "openai-codex/gpt-5.6-sol",
    "openai-codex/gpt-6-luna",
    "synthetic/hf:moonshotai/Kimi-K3.1-Pro",
    "synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1214",
    "synthetic/hf:zai-org/GLM-5.3",
    "synthetic/hf:zai-org/GLM-5.3-Flash",
    "xai/grok-4.6",
    "xai/grok-4.7"
  ],
  "cacheWarming": "streaming",
  "transport": "auto",
  "httpIdleTimeoutMs": 300000,
  "quietStartup": true,
  "markdown": { "mermaid": "streaming" },
  "terminal": { "showTerminalProgress": true, "imageWidthCells": 60 },

  "agentLanguage": "English",
  "agentStyle": "balanced",
  "agentPersona": "pessimistic",
  "agentOnUsageLimit": "none",
  "sessionAutoName": true,
  "sessionAutoNameModel": "openai/gpt-6-luna",

  "hooks": {
    "Stop": [
      {
        "hooks": [{ "type": "command", "command": "$HOME/bin/notify-done.sh", "timeout": 5 }]
      }
    ]
  }
}
```

| Keys                                                                                                                              | Set by                | Notes                                                                                                                                                                                                                                                                                                                                                                                          |
| --------------------------------------------------------------------------------------------------------------------------------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages`, `extensions`, `skills`, `prompts`                                                                                     | Installer             | Absolute checkout paths; rerun the installer after you move the checkout.                                                                                                                                                                                                                                                                                                                      |
| `theme`, `tuiMode`, `fullscreenExitOutput`, `fuzzyFileMentions`, `compaction`                                                     | You                   | `compaction.reserveTokens` sets how far below the context window compaction starts (summaries use the model's output limit), and `compaction.keepRecentTokens` sets how much recent context is kept without summarizing. Context limits are `/preferences` presets.                                                                                                                            |
| `modelThinkingLevels`                                                                                                             | You                   | Keyed by the exact `provider/modelId`. A checkout `.pi/settings.json`, when present, only adds entries for models you have not set.                                                                                                                                                                                                                                                            |
| `defaultProvider`, `defaultModel`, `defaultThinkingLevel`, `enabledModels`                                                        | You                   | The startup model and thinking level; `enabledModels` limits model cycling.                                                                                                                                                                                                                                                                                                                    |
| `cacheWarming`, `transport`, `httpIdleTimeoutMs`, `quietStartup`, `markdown`, `terminal`                                          | You                   | Pi runtime settings. `cacheWarming` is read only from the global file and accepts `off`, `streaming`, or `idle` (the default).                                                                                                                                                                                                                                                                 |
| `agentLanguage`, `agentStyle`, `agentPersona`, `agentOnUsageLimit`, `sessionAutoName`, `sessionAutoNameModel`, `promptSuggestion` | You or `/preferences` | choco-pi reads these only from the global file. `agentStyle` is `balanced` (the default), `concise`, `explanatory`, or the name of a style file in `~/.pi/agent/agent-styles/`. Defaults: `agentPersona` is `pessimistic`, `agentOnUsageLimit` is `none` (the other values are `fallback` and `auto-resume`), `sessionAutoNameModel` is `openai/gpt-6-luna`, and `promptSuggestion` is `true`. |
| `hooks`                                                                                                                           | You                   | Claude Code hook format. choco-pi-hooks also reads hooks from `.claude` and `.agents` settings files, as its [README](../../packages/choco-pi-hooks/README.md) describes. Hooks that come with a project need your approval ([Hooks and project trust](#hooks-and-project-trust)).                                                                                                             |

## choco-pi extension settings

choco-pi extensions keep their settings in the global `settings.json`, under one top-level `chocoPi` key with one object per extension. Pi carries this key through unchanged when it saves its own settings. The small `settings.json.choco-lock` folder next to the file keeps choco-pi sessions from overwriting each other's changes; leave it in place.

| Key                            | Extension             | Former file in the agent directory                                                     |
| ------------------------------ | --------------------- | -------------------------------------------------------------------------------------- |
| `chocoPi.advisor`              | Advisor               | `advisor.json`                                                                         |
| `chocoPi.webSearch`            | Web search            | `web-search.json` ([other locations](web-search.md#provider-selection-and-precedence)) |
| `chocoPi.synthetic`            | Synthetic provider    | `extensions/synthetic.json`                                                            |
| `chocoPi.subagents`            | Subagents             | `subagents.json`, when it is your own file and not the installer's link                |
| `chocoPi.backgroundCompaction` | Background compaction | `extensions/background-compaction.json`                                                |
| `chocoPi.codex`                | Codex adapter         | `choco-pi-codex.json`                                                                  |
| `chocoPi.ui`                   | TUI                   | `choco-pi-ui.json`, then `pi-choco-ui.json` and `zentui.json`                          |

Change these settings in `/preferences` rather than by hand where you can. Provider-specific settings are in one submenu, `/preferences` → Model → Providers (or `/preferences providers`), with a section each for OpenAI Codex, Anthropic, xAI, and Synthetic; a section appears only when its provider's settings are available. Synthetic's switches (web search, the quotas command, usage status, quota warnings, and the sub bar integration) and its utility API proxy are in its Synthetic section; the `/synthetic:settings` command has been removed.

When an extension starts and its section is missing, it copies its former file into the section once and renames the file to `<name>.migrated`, for example `advisor.json.migrated`. It never overwrites an existing section, so a later copy of the old file is ignored. A former file that is not valid JSON, or that the extension rejects, stays where it is and the extension shows a warning; fix or delete the file.

These settings are global only. Project files that used to override them (`.pi/advisor.json`, `.pi/subagents.json`, `.pi/extensions/synthetic.json`, and `.pi/extensions/background-compaction.json`) are no longer read and are never copied into the global file, and a `chocoPi` key in a project `.pi/settings.json` is ignored too. When such a project file exists, an interactive session shows a one-time notice: `<path> is no longer read. <Name> settings are global only: <agentDir>/settings.json → chocoPi.<section>.` choco-pi records each notice it has shown in `chocoPi.legacyProjectNotices`. The folder-scoped Codex file `.pi/choco-pi-codex.json` keeps working as before.

## Advisor settings

The advisor reads `chocoPi.advisor` from the global settings:

```json
{
  "chocoPi": {
    "advisor": {
      "enabled": true,
      "model": "anthropic/claude-fable-5-2",
      "effort": "low",
      "maxUses": 3
    }
  }
}
```

`effort` accepts `off` through `max`, and `maxUses` must be at least 1. `maxUses` limits the consults after each of your messages; consults that a Code Mode script makes count too, and only those on the current branch of the session count. Without the section, the advisor is disabled. The [advisor README](../../packages/choco-pi-advisor/README.md) lists the defaults and limits.

## Hooks and project trust

Hooks run commands on your computer. Your own hooks, in the global settings files, need no approval. Hooks that come with a project, in `settings.json` or `settings.local.json` under its `.claude`, `.agents`, or `.pi` folder, run only when one of these is true:

- You saved a decision to trust the project folder or a folder above it.
- You started this run with `choco-pi --approve` (`pi --approve` for the profile installed into Pi).
- `defaultProjectTrust` is `"always"` in the global `settings.json`.
- You allowed the hooks in this process when choco-pi asked.

In the terminal, choco-pi asks once when the session starts, also for a repository that has only `.claude` settings. If you answer Pi's own trust question with **Trust (this session only)**, the question about hooks appears once more, because Pi does not save that answer. Print, JSON, and RPC mode, which Zed uses, do not ask: they skip the project's hooks and name the skipped files in a notice.

`/hooks` shows the hooks and whether the project's hooks are on. `/hooks trust` and `/hooks untrust` save your decision and apply it to the running session; Pi uses the same decision for the project's other `.pi` resources. A session started with `--no-approve` keeps project hooks off until you restart it. If you refuse a nested folder, its hooks stay off even when you trust the project around it, and the same holds in the project's Git worktrees.

When you write hooks, keep these limits in mind:

- Esc cancels the hooks of the running turn and the processes they started. It does not cancel asynchronous hooks (`async` or `asyncRewake`).
- A background process that a hook started, with its output redirected, keeps running after the hook has finished normally, even after you quit.
- On macOS and Linux, command hooks have no terminal, so they cannot use `/dev/tty`.
- A `FileChanged` matcher that contains a folder, such as `sub/config.json`, is relative to the project folder. On Linux, choco-pi watches only the project folder itself, its settings folders, and the paths you name, so a bare file name does not match in subfolders.

The [choco-pi-hooks README](../../packages/choco-pi-hooks/README.md) describes the supported events and the exact trust rules.

## Automatic code checks

choco-pi-lsp runs these checks and maintenance steps without being asked. Some of them change files or download tools:

| When                          | What it does                                                                                                                                                                                                                        | How to turn it off                                                        |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| After each edit               | Checks the file with language servers, linters, and structural rules, and adds blocking findings to the tool result                                                                                                                 | `--no-lsp` for the language servers, `--no-lens` for all of it            |
| When a turn ends              | Runs the tests related to the edited files in the background and reports failures to the agent                                                                                                                                      | `--no-tests`                                                              |
| When the agent finishes       | Applies lint fixes to the edited files; a newly written file may be fixed right after the write                                                                                                                                     | `--no-autofix`                                                            |
| When the agent finishes       | Reformats the edited files                                                                                                                                                                                                          | `--no-autoformat`                                                         |
| When a tool is missing        | Downloads linters, formatters, and language servers                                                                                                                                                                                 | `CHOCO_PI_LSP_DISABLE_TOOL_INSTALL=1`                                     |
| When a session starts         | Indexes the words in the project; a full start also installs the default tools for the project's languages and scans for TODO comments and, in JavaScript and TypeScript projects, exports, calls, and security problems (Opengrep) | `CHOCO_PI_LSP_STARTUP_MODE=minimal`, or `--no-opengrep` for Opengrep only |
| 30 seconds after a full start | Updates at most one installed tool that has not been checked for a week                                                                                                                                                             | `CHOCO_PI_LSP_DISABLE_TOOL_REFRESH=1`                                     |
| When a session starts         | Records the running instance and stops language servers that a crashed instance left behind                                                                                                                                         | `CHOCO_PI_LSP_INSTANCE_REGISTRY=0`                                        |
| When the agent works          | Adds guidance and findings to the model's context                                                                                                                                                                                   | `--no-lens-context`                                                       |

With `--no-lens`, or `lens.enabled` set to `false` in the configuration file below, nothing in this table starts, including the session-start scans, tool installs, and updates. `/lens-toggle` turns the checks on or off during a session. Turning them on does not run the start-up work that was skipped.

The first session of a process builds only the word index; later sessions in that process, for example after `/new`, do the full start. To choose the mode yourself, set `CHOCO_PI_LSP_STARTUP_MODE` to `full`, `quick` (only the word index), or `minimal` (no index, installs, updates, or scans). Print mode does none of this work unless you set the variable.

A flag applies to one run. To keep a setting, put it in `~/.choco-pi-lsp/config.json`, which the standalone command reads too. The sections are `lens`, `lsp`, `tests`, `autofix`, `format`, `opengrep`, and `contextInjection`:

```json
{
  "autofix": { "enabled": false },
  "format": { "enabled": false }
}
```

A project can set `autofix` and `format` for itself in `.choco-pi-lsp.json`.

In a project that Pi does not trust, choco-pi-lsp starts no language servers, runs no project linters, formatters, or tests, and downloads nothing. Checks that only read the text still run.

Tools that choco-pi-lsp downloads as release files, such as ShellCheck, have a pinned version and checksum, and a file that does not match is not installed. Tools from npm, pip, and gem come from those registries, most of them without a pinned version.

## Built-in extensions

Pi 1.5 ships built-in `codemode`, `tool-search`, `mcp`, and `llama.cpp` extensions. choco-pi uses Pi's built-in MCP but disables `codemode` and `tool-search` with `"extensions": ["-builtin:codemode", "-builtin:tool-search"]`, because it has its own `exec` code-mode bridge and its own `tool_search`. The profile installer writes this policy into the global settings and removes any other built-in exclusions.

MCP servers are configured in the agent directory's `mcp.json`, in Pi's built-in format: `~/.pi/agent/mcp.json` for the profile installed into Pi, and `~/.choco-pi/agent/mcp.json` for the standalone command. To convert a file written for the retired `pi-mcp-adapter` fork, run `node scripts/translate-mcp-config.ts` from the checkout, or `choco-pi self exec node ~/.choco-pi/app/scripts/translate-mcp-config.ts` for the standalone command. The script prints a redacted dry-run diff and writes only with `--apply`, keeping a timestamped backup.
