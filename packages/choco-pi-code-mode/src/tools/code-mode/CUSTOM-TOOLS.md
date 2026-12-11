# Code Mode custom tools

Read this only to work on custom-tool definitions, not to call them. Do not enable bundled examples unless the user asks.

## Definitions

Definitions are top-level `*.toml` files in either location:

- global: `~/.pi/agent/codex-conversion-custom-tools/`, or `$PI_CODING_AGENT_DIR/codex-conversion-custom-tools/` when configured
- project-local in trusted projects: `<session-cwd>/.pi/codex-conversion-custom-tools/`

Only the active session working directory is checked; parent directories are not searched. Project-local definitions are ignored unless Pi trusts the project. A project-local definition replaces a global definition with the same tool name. Each filename becomes a JavaScript method on `tools`, so use a JavaScript-compatible identifier.

Definitions remain live for execution, but the custom-tool prompt is snapshotted when a session starts. A promoted tool added or renamed during a session remains deferred until compaction, reload, or a new, resumed, or forked session. Compaction refreshes custom-tool promotion for subsequent turns.

```toml
usage = 'await tools.port_info(port_number)'
description = "Returns listener and owning-process information."
output = "Normalized JSON."
command = "./port-info/port-info.mjs"
input = "arg"
defer_loading = true
yield_time_ms = 30000
```

Required fields:

- `usage`: exact JavaScript invocation contract.
- `command`: executable name or path.

Optional fields:

- `description`: discovery detail not clear from the name and usage.
- `output`: reliable result contract; documentation only.
- `args`: fixed string arguments before model input.
- `input`: `"arg"` (default) or `"stdin"`.
- `defer_loading`: defaults to `true`.
- `yield_time_ms`: non-negative integer controlling how long `exec` initially waits when the source directly invokes this tool. It overrides the `// @exec` value and is not exposed as a model-facing argument. If one cell directly invokes several configured tools, the largest value wins.

Unknown fields and invalid definitions disable only that named tool. The tool remains visible in `exec` and throws its configuration error when called, while valid custom tools and built-in Code Mode tools remain available. An invalid project-local definition still suppresses a same-named global definition rather than silently changing behavior. Invalid JavaScript identifiers and unreadable tool directories, which cannot be represented as named tools, are reported through Pi. Bare commands resolve through `PATH`; relative commands resolve from the TOML directory. JavaScript commands run with Pi's JavaScript runtime. Commands run directly without shell expansion.

## Deferred tools

Deferred tools remain callable but add nothing tool-specific to the provider schema or system prompt. `api("port_info")` shows a tool's usage and description; `ALL_TOOLS` lists the metadata of deferred tools, excluding bundled and promoted tools:

```js
text(ALL_TOOLS.map(({ name }) => name));
text(ALL_TOOLS.find(({ name }) => name === "port_info"));
```

Set `defer_loading = false` only for stable, frequently used tools. Promotion adds only `usage` to the system prompt; full help remains local.

## Bundled examples

Working, disabled templates ship under the package root's `examples/custom-tools/` directory:

- `browser`: controls a logged-in Chromium browser through CDP with bounded Codex `web__run`-style operations; optional SSH routing ships disabled.
- `herdr_agent`: finds and coordinates Pi agents in Herdr panels; use with `skills` for advanced Herdr orchestration.
- `skills`: lazily queries a general workflow catalog from the corresponding global or project-local `lazy-skills/` directory.
- `more_skills`: lists or loads additional skills from the corresponding global or project-local `more-skills/` directory.
- `port_info`: cross-platform listener and process diagnostics.
- `semantic_grep`: queries an existing index owned by an installed and configured `@howaboua/pi-semantic-grep`.
- `sites` and `sites_documentation`: a curated, private-API bridge to the ChatGPT Sites beta using Pi's OpenAI Codex OAuth; keep both definitions together.
- `spawn_agent`: launches isolated explorer or reviewer Pi processes.
- `vent`: appends batched workflow-friction notes to `VENT.md`.
- `workflows_create`: creates or updates repo-local workflow skills.

To enable one, copy its top-level TOML and matching companion directory into `codex-conversion-custom-tools/`, preserving their relative layout. Examples are references, not defaults; never copy or enable one merely because it exists.

For `skills`, keep general workflows in global `lazy-skills/` and repository SOPs in normal `.pi/skills/`. The nonstandard name is deliberate: otherwise Pi discovers and advertises the global library at startup before the custom tool can load it lazily. Native skills remain enabled unless Pi is started with `--no-skills`.

## Execution

Every custom tool accepts one string and resolves to one string. Use `JSON.stringify(...)` when a command expects structured input. Commands inherit Pi's working directory, environment, permissions, and cancellation signal; the restricted JavaScript cell provides `console.*`, top-level `return`, `api`, `searchTools`, `describeTool`, `describeNamespace`, `models.classify`, and session-persisted `store`/`load`, while still having no Deno, Node, filesystem, network, or browser globals. Use `text()`, `notify()`, `console.*`, or top-level `return` for output; `notify()` rejects empty or whitespace-only text. Only tools exposed to code mode are callable as `tools.<name>`; call direct-only Pi tools outside `exec`. Notebook cells instead provide persistent Deno TypeScript, console, imports, npm packages, and Web APIs.

Before a restricted cell starts, `exec` parses its JavaScript and scans executable tokens for unsupported globals. A `tools.<name>` that differs from exactly one registered tool's name only in case or punctuation calls that tool; the exact name always wins, and direct-only tools stay direct-only. It rejects a `tools.<name>` reference only when the reference is unconditional at the cell's top level and the name matches no tool registered inside or outside code mode, or matches several tools by case and punctuation. Guarded references and references to real direct Pi tools run to the namespace guard, which reports code-mode tools, close matches, and direct registration. String, comment, template-text, and regular-expression contents do not count as references. Notebook cells skip the restricted-global and JavaScript-only checks. The scan does not inspect command strings or reinterpret non-zero command exits.

Successful commands return trimmed stdout, then stderr when stdout is empty, then `(no output)`. Non-zero exits include stderr. Combined output is capped at 50 KiB, and cancellation terminates the delegated process group where supported.

Code-mode `apply_patch` accepts one patch string. The native applier remains authoritative for first-match, `@@` anchor, and fuzzy resolution. If it rejects a hunk, the failure adds current line counts, anchor-scoped candidate ranges, and exact re-read windows. Bridged `read` and `edit` failures provide the same focused recovery data. UI tools that require observation state identify `observe_ui` as the prerequisite instead of returning the raw host error.

Prefer a custom tool over another Pi extension for occasional command-backed capabilities. Use an extension when the capability needs lifecycle events, custom UI, Pi session state, provider interception, or a directly exposed provider schema.
