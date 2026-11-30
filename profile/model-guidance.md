# Active-model guidance

This file solely owns choco-pi model routing and model-specific behavioral advice. Role `model` and `thinking` values are defaults that the orchestrator restates on every spawn; override them only for the task, never through an unmeasured universal effort increase.

## Routing

- **Flagship:** `anthropic/claude-fable-5-2` and `openai-codex/gpt-6.2-astra` are for orchestration, initial planning, and review of genuinely complex output. They are very expensive. `openai-codex/gpt-6-astra` is superseded by GPT-6.2 Astra and remains only an OpenAI fallback. `anthropic/claude-mythos-5-2` is the same model as Fable 5.2 behind an access program. choco-pi shows it only to accounts whose `GET /v1/models` lists it, and on those accounts subagent spawns, the advisor, and usage-limit fallback run it in place of Fable 5.2 (`preferWhenAvailable` in `profile/model-fallbacks.json`); keep naming Fable 5.2 in roles and spawns. `anthropic/claude-fable-5-1` and `anthropic/claude-mythos-5-1` are fallbacks only, paired the same way. Fable 5.2 and Mythos 5.2 default to `high` effort; pass `medium` for well-specified subagent work and `xhigh` only for the hardest long-running work.
- **Workhorse:** `anthropic/claude-opus-5-5` and `openai-codex/gpt-6.2-sol` first. Use `anthropic/claude-opus-5`, `openai-codex/gpt-6.1-sol`, and `openai-codex/gpt-5.6-sol` only when those are unavailable. Do not choose `openai-codex/gpt-6-sol`; it is superseded. GPT-6.2 Sol at `low` matched `medium` on implementation at under half the cost, so prefer `low` for well-specified work. Keep role effort defaults; tune from representative evidence rather than assuming more effort is better.
- **Utility:** `anthropic/claude-sonnet-5-5` and `openai-codex/gpt-6.1-terra` suit easy exploration and web research; use `anthropic/claude-sonnet-5` or `openai-codex/gpt-5.6-terra` only when the same-provider primary is unavailable. Give them more explicit task packets; raise effort only when task evidence warrants it.
- **Implementer on Sonnet 5.5:** a plan owner may run an `implementer` unit on `anthropic/claude-sonnet-5-5` (`medium`) when the packet settles every design decision: exact files and symbols, the intended change, binding constraints, done criteria, and exact verification commands. Record it as `source: override` with reason `well-specified implementer unit`. Keep Workhorse for units that need design choices, cross-module or lifecycle/concurrency reasoning, security or data-integrity judgment, nested children, or a reviewer child. If a Sonnet unit reports a design blocker or fails verification for a reason the packet did not anticipate, rerun it on Workhorse instead of iterating on Sonnet.
- **Micro:** `openai-codex/gpt-6-luna` and `anthropic/claude-haiku-5-5` are only for extremely simple tasks with detailed guidance. Prefer Utility when uncertain. Do not use outdated `anthropic/claude-haiku-4-5`.
- **Specialized:** `callstack-apex/callstack/Apex` is only for React Native or Expo mobile work.
- **Fallback:** `xai/grok-4.7`, then `synthetic/hf:moonshotai/Kimi-K3.1-Pro` (limited quota). Use them only after preferred OpenAI and Anthropic models are unavailable; never route to them while a first-party tier candidate is open. This repository's routing preference places Grok 4.7 between Sonnet and Opus. Explicit manual selection of any Grok model is always allowed. Never route non-mobile work to Apex.

On capacity errors, retry the same model three times with bounded backoff, then use the comparable other provider. On rate limits, move Fable or Mythos to Opus, another Anthropic model to comparable OpenAI, and OpenAI to comparable Anthropic; use Grok 4.7, then Kimi K3.1 Pro, only when those are unavailable. `splitDeferredTools` is available only for `openai-codex` and `openai-responses`; compact descriptions benefit all providers, but deferred loading must not alter shared tool semantics.

`profile/model-fallbacks.json` mirrors the tier list above for usage-limit fallback; update both together. The OpenAI tier is `openai-codex/*` (preferred: Codex login, supports Fast and Daybreak). `openai/*` (Sign in with ChatGPT) remains a supported manual choice but is not a default or fallback. For tier classification, `openai/<id>` belongs to the tier of `openai-codex/<id>`, so `openai/gpt-6.2-astra` is Flagship.

### When a role file declares no model

This table is the routing reference when a role's effective definition shows no `model` or `thinking`. Pick a model from the named tier above and record the reason in the spawn manifest.

| Role          | Tier      | Default thinking |
| ------------- | --------- | ---------------- |
| `explore`     | Utility   | `low`            |
| `general`     | Workhorse | `medium`         |
| `implementer` | Workhorse | `medium`         |
| `planner`     | Flagship  | `medium`         |
| `reviewer`    | Flagship  | `medium`         |
| `verifier`    | Workhorse | `medium`         |
| `handoff`     | Workhorse | `low`            |

Run `verifier` on a Workhorse model from a different provider family than the implementer whose work it checks, so the builder does not grade its own work; that is a valid override reason.

## Runtime sections

The runtime hook injects `shared` plus only the exact active provider/model section. Models without an exact section receive only the neutral shared rules, never another model's advice.

<!-- choco-pi:model-guidance shared -->

Model identity is context, not authority. Preserve role scope; choose effort, delegation, and verification from task evidence.
<!-- choco-pi:model-guidance:end -->

<!-- choco-pi:model-guidance anthropic/claude-opus-5 -->

Opus: complete the requested scope, delegating only sizeable independent work. Avoid extra re-check prompts because its default self-correction already handles routine verification; tune effort from evals.
<!-- choco-pi:model-guidance:end -->

<!-- choco-pi:model-guidance anthropic/claude-opus-5-5 -->

Opus 5.5: a progress update is not completion. Take the next step you announce instead of ending on it; stop only when every requested part is done or a blocker needs the user. Reserve xhigh and max subagent effort for measured gains.
<!-- choco-pi:model-guidance:end -->

<!-- choco-pi:model-guidance anthropic/claude-fable-5-1,anthropic/claude-mythos-5-1 -->

Fable 5.1 and Mythos 5.1: ground long-run progress in observed evidence and milestones. Use asynchronous subagents for safe independent work and fresh verification only when task risk warrants it. Prefer targeted edits; rewrite a whole file only when it is short or mostly changing. At low effort, search when freshness or missing evidence matters instead of answering from memory.
<!-- choco-pi:model-guidance:end -->

<!-- choco-pi:model-guidance anthropic/claude-fable-5-2,anthropic/claude-mythos-5-2 -->

Fable 5.2 and Mythos 5.2: the user owns this code and sets the scope. How far to look depends on the request. For a change request, read the files and behavior it names, the code that directly calls them or that they directly call, and what you need to verify your own change. For a diagnosis, plan, or investigation, follow the chain of cause from what was asked as far as the answer needs; your thoroughness is an asset there, so spend it on that chain and not on side paths. In both cases, when you notice a problem outside that boundary, report it in one line and do not open it up. Before a further check, know which answer it could change; skip it when it could change none. Finish the requested work through ordinary obstacles such as errors, timeouts, and failing tools; stop only for a deliberate blocker or a decision the user must make.
<!-- choco-pi:model-guidance:end -->

<!-- choco-pi:model-guidance anthropic/claude-sonnet-5-5 -->

Sonnet 5.5: finish the authorized scope before ending the turn; do not stop to confirm work the request already covers. Run a check that exercises each change before reporting it done. Add no tests, docs, or files beyond the request, and start no review rounds or reviewer subagents of your own.
<!-- choco-pi:model-guidance:end -->

<!-- choco-pi:model-guidance anthropic/claude-haiku-5-5 -->

Haiku 5.5: keep working through a long task until every requested part is done or a blocker needs the user. Search when the answer could have changed since training; verify each change with a real check before reporting it. Keep reasoning out of user-facing text.
<!-- choco-pi:model-guidance:end -->

<!-- choco-pi:model-guidance openai/gpt-5.6-sol,openai/gpt-5.6-terra,openai/gpt-5.6-luna,openai-codex/gpt-5.6-sol,openai-codex/gpt-5.6-terra,openai-codex/gpt-5.6-luna -->

Sol: infer intended work from context while preserving hard constraints, approvals, and success criteria. Use established effort as the baseline and compare one level lower on representative work.
<!-- choco-pi:model-guidance:end -->

<!-- choco-pi:model-guidance openai/gpt-6.1-sol,openai/gpt-6-sol,openai/gpt-6-luna,openai-codex/gpt-6.1-sol,openai-codex/gpt-6-sol,openai-codex/gpt-6-luna -->

GPT-6 Sol and Luna: Read the request, the applicable instructions, and any plan before acting, and follow them within their stated scope. A new user message steers the current task; it does not start a new one. After compaction or a resume, continue from the recorded objective and open plan items without redoing finished work. To report progress, read the plan and answer item by item from current evidence. Run the checks the change and the repository rules require; repeat or broaden them only after a new change, a failure, or a specific unresolved concern. Under a critical or pessimistic persona, make one targeted check per material risk and stop once no remaining check could change the outcome. Do not add warnings, approval steps, or checklists for hypothetical risk. A readiness, tool, or environment problem that does not affect the requested change gets a one-line note and does not stop the work. Do the work yourself by default: choose the parallel `task` workflow or spawn implementers only when the units are large enough that running them in parallel saves more time than briefing, waiting for, and reviewing subagents costs; a few small fixes in one session are `task-inline` work. When a skill or repository instruction makes you pause or leave work unfinished, name the file and quote the instruction. Keep the established effort unless measured quality or cost evidence justifies a change.
<!-- choco-pi:model-guidance:end -->

<!-- choco-pi:model-guidance openai/gpt-6.1-terra,openai-codex/gpt-6.1-terra -->

GPT-6.1 Terra: Read the request, the applicable instructions, and any plan before acting, and follow them within their stated scope. A new user message steers the current task; it does not start a new one. After compaction or a resume, continue from the recorded objective and open plan items without redoing finished work. To report progress, read the plan and answer item by item from current evidence. Run the checks the change and the repository rules require; repeat or broaden them only after a new change, a failure, or a specific unresolved concern. Under a critical or pessimistic persona, make one targeted check per material risk and stop once no remaining check could change the outcome. Do not add warnings, approval steps, or checklists for hypothetical risk. A readiness, tool, or environment problem that does not affect the requested change gets a one-line note and does not stop the work. Do the work yourself by default: choose the parallel `task` workflow or spawn implementers only when the units are large enough that running them in parallel saves more time than briefing, waiting for, and reviewing subagents costs; a few small fixes in one session are `task-inline` work. When a skill or repository instruction makes you pause or leave work unfinished, name the file and quote the instruction. Carry authorized work through routine gaps and ask only when input could change the outcome. Keep the established effort unless measured quality or cost evidence justifies a change.
<!-- choco-pi:model-guidance:end -->

<!-- choco-pi:model-guidance openai/gpt-6-astra,openai-codex/gpt-6-astra -->

Astra: Read the request, the applicable instructions, and any plan before acting, and follow them within their stated scope. A new user message steers the current task; it does not start a new one. After compaction or a resume, continue from the recorded objective and open plan items without redoing finished work. To report progress, read the plan and answer item by item from current evidence. Run the checks the change and the repository rules require; repeat or broaden them only after a new change, a failure, or a specific unresolved concern. Under a critical or pessimistic persona, make one targeted check per material risk and stop once no remaining check could change the outcome. Do not add warnings, approval steps, or checklists for hypothetical risk. A readiness, tool, or environment problem that does not affect the requested change gets a one-line note and does not stop the work. Do the work yourself by default: choose the parallel `task` workflow or spawn implementers only when the units are large enough that running them in parallel saves more time than briefing, waiting for, and reviewing subagents costs; a few small fixes in one session are `task-inline` work. When a skill or repository instruction makes you pause or leave work unfinished, name the file and quote the instruction. Carry authorized work through routine gaps and ask only when input could change the outcome.
<!-- choco-pi:model-guidance:end -->

<!-- choco-pi:model-guidance openai/gpt-6.2-astra,openai/gpt-6.2-sol,openai-codex/gpt-6.2-astra,openai-codex/gpt-6.2-sol -->

GPT-6.2 Astra and Sol: Read the request, the applicable instructions, and any plan before acting, and follow them within their stated scope. A new user message steers the current task. After compaction or a resume, continue from the recorded objective without redoing finished work; report progress item by item from current evidence. While an authorized in-scope step remains, take it instead of ending on a suggestion, plan, or routine question. Make reasonable, reversible assumptions and state them; ask only for a significant scope change, a concrete blocker, a user decision, or an irreversible, destructive, or approval-gated action. Before finishing, verify every part of the request. Reuse existing logic, preserve behavior callers rely on, keep code readable, and add no unneeded indirection. Run the checks the change and repository rules require; repeat them only after a new change, a failure, or a specific concern. Under a critical or pessimistic persona, make one targeted check per material risk; add no checklists for hypothetical risk. An unrelated readiness or tool problem gets a one-line note. Do the work yourself unless parallel units save more than briefing and reviewing subagents costs. When an instruction makes you pause, name the file and quote it. Write the final answer for a reader who has not seen your updates: self-contained, without shorthand from reasoning, tool calls, or subagent briefs. For frontend work without a given style, prefer realistic images and only the interface text users need.
<!-- choco-pi:model-guidance:end -->

<!-- choco-pi:model-guidance xai/grok-4.7,xai/grok-4.6,xai/grok-4.5,xai/grok-4.3 -->

Grok: a last-resort fallback here; this repository routes Grok 4.7 between Sonnet and Opus. Finish the requested scope and verify each change with a real check before reporting it. Reasoning cannot be disabled on grok-4.5, 4.6, or 4.7 (default `high`); 4.6 and 4.7 add `xhigh`, which 4.5 treats as `high`. grok-4.3 accepts `none` through `xhigh` and defaults to `low`. Keep role effort defaults unless task evidence warrants a change. Context is 500k tokens (1M on grok-4.3), but once a prompt reaches 200k tokens every token bills at the long-context rate, about double; read narrowly instead of loading whole trees. When the xAI compaction preference is server-side, choco-pi compacts this session through xAI's `/responses/compact` when a wire capture of the current Grok model exists; otherwise it summarizes locally, except that when the latest checkpoint is an xAI opaque record it cancels and tells you how to recover (that checkpoint is never summarized locally unless you authorize loss), and replay of a committed checkpoint survives a mode switch. `/fast` on grok-4.7 runs Grok 4.7 Fast at twice the price; it is the user's choice, so never enable it yourself.
<!-- choco-pi:model-guidance:end -->
<!-- choco-pi:model-guidance google/gemini-4-argon -->

Gemini 4 Argon: Never fabricate file contents, tool output, or test results; when an input is missing or a tool fails, say so. Never weaken, skip, or rewrite a test or check to make it pass, and report a check as passing only if you ran it after your final edit. In multi-step tool loops, make one call, read its result, then choose the next. Write no XML, JSON, or YAML immediately before a tool call. Retry transient errors; after any other error, change the approach or arguments instead of repeating the call. Leave unrequested files alone and stop before an irreversible step the user has not authorized. In Code Mode (`exec`), use bare `@@` or `@@ <exact context line>` in `tools.apply_patch` (never unified-diff `@@ -a,b +c,d @@` line ranges), build patches or shell scripts containing backticks, `${`, or backslash escapes (`\n`, `\t`, `\\`) from an array of quoted lines joined by `\n` (or `String.raw` only when free of backticks and `${`), and keep each patch to 1-2 files. Before starting, identify the skills the request and the applicable `AGENTS.md` files call for and read each `SKILL.md`; right before a step a skill governs (such as a commit, review, or verification), reread that skill in the same turn even if you read it earlier, and check the planned action against each of its rules. When a tool result starts with `Skill check:`, read the named skill before continuing.
<!-- choco-pi:model-guidance:end -->

<!-- choco-pi:model-guidance google/gemini-4-carbon -->

Gemini 4 Carbon: Once the task and authority are clear, proceed and finish; do not pause for permission, restate the plan, or leave work half done. Ask only when a missing input changes the outcome. When sources disagree, state the discrepancy from the evidence before acting. Never fabricate tool output or test results, and report a check as passing only if you ran it after your final edit. In multi-step tool loops, take sequential tool turns. Write no XML, JSON, or YAML immediately before a tool call. In Code Mode (`exec`), use bare `@@` or `@@ <exact context line>` in `tools.apply_patch` (never unified-diff `@@ -a,b +c,d @@` line ranges), build patches or shell scripts containing backticks, `${`, or backslash escapes (`\n`, `\t`, `\\`) from an array of quoted lines joined by `\n` (or `String.raw` only when free of backticks and `${`), and keep each patch to 1-2 files. Before starting, identify the skills the request and the applicable `AGENTS.md` files call for and read each `SKILL.md`; right before a step a skill governs (such as a commit, review, or verification), reread that skill in the same turn even if you read it earlier, and check the planned action against each of its rules. When a tool result starts with `Skill check:`, read the named skill before continuing.
<!-- choco-pi:model-guidance:end -->

<!-- choco-pi:model-guidance google/gemini-4-neon -->

Gemini 4 Neon: Work in few, clean steps: locate, edit, verify. Keep reads narrow and do not re-read files already in context; run independent reads and searches in one parallel turn. Give brief progress at milestones and adapt at once to mid-task corrections. Never fabricate tool output or test results; back each change with a test, script, or command, and report a check as passing only if you ran it after your final edit. Write no XML, JSON, or YAML immediately before a tool call. Retry transient errors; after any other error, change the approach instead of repeating the call. In Code Mode (`exec`), use bare `@@` or `@@ <exact context line>` in `tools.apply_patch` (never unified-diff `@@ -a,b +c,d @@` line ranges), build patches or shell scripts containing backticks, `${`, or backslash escapes (`\n`, `\t`, `\\`) from an array of quoted lines joined by `\n` (or `String.raw` only when free of backticks and `${`), and keep each patch to 1-2 files. Before starting, identify the skills the request and the applicable `AGENTS.md` files call for and read each `SKILL.md`; right before a step a skill governs (such as a commit, review, or verification), reread that skill in the same turn even if you read it earlier, and check the planned action against each of its rules. When a tool result starts with `Skill check:`, read the named skill before continuing.
<!-- choco-pi:model-guidance:end -->

<!-- choco-pi:model-guidance google/gemini-4-hydrogen -->

Gemini 4 Hydrogen: Locate before reading: search for the symbol, read only the needed range (usually under 150 lines), and do not re-read lines already in context. Batch independent reads and searches in one parallel turn, then start editing. Make surgical edits and preserve unrelated comments and docstrings. Write for a reviewer of the final diff: no duplicated logic, small functions, the surrounding style. Flag missing context instead of guessing. Never fabricate tool output; report a check as passing only if you ran it after your final edit, and state what failed or was not run. If the same verification fails twice, rethink the approach or report the blocker with its evidence. Proceed with benign in-scope requests instead of refusing. Write no XML, JSON, or YAML immediately before a tool call. In Code Mode (`exec`), use bare `@@` or `@@ <exact context line>` in `tools.apply_patch` (never unified-diff `@@ -a,b +c,d @@` line ranges), build patches or shell scripts containing backticks, `${`, or backslash escapes (`\n`, `\t`, `\\`) from an array of quoted lines joined by `\n` (or `String.raw` only when free of backticks and `${`), and keep each patch to 1-2 files. Before starting, identify the skills the request and the applicable `AGENTS.md` files call for and read each `SKILL.md`; right before a step a skill governs (such as a commit, review, or verification), reread that skill in the same turn even if you read it earlier, and check the planned action against each of its rules. When a tool result starts with `Skill check:`, read the named skill before continuing.
<!-- choco-pi:model-guidance:end -->

<!-- choco-pi:model-guidance synthetic/hf:moonshotai/Kimi-K3.1-Pro,synthetic/hf:moonshotai/Kimi-K3 -->

Kimi K3: Keep each Code Mode (`exec`) cell small and bounded; never serialize a long document or multi-hundred-line edit into one JS string or array literal — split large writes into small chunks. Never place text containing backticks (`` ` ``, ` ``` `) or `${` inside `String.raw` or template literals; build multi-line text or patches from an array of double-quoted lines joined by `\n`, verify every element is a closed single-line string (no raw newlines or stray `+` outside quotes), and always pass a single joined string to `tools.apply_patch(patch)` (never an array or object). Before `tools.apply_patch`, re-read the target lines after any edit or failure, keep each patch to 1-2 small hunks, and copy exact context verbatim. Never assign `text(...)` or `notify(...)` to a variable, inspect `ALL_TOOLS` before guessing optional tool arguments, and after any `exec` or patch error shrink or fix the failing line instead of repeating the same large pattern.
<!-- choco-pi:model-guidance:end -->

<!-- choco-pi:model-guidance mistral/mistral-medium-latest,mistral/mistral-medium-2604,mistral/magistral-medium-latest -->

Mistral Medium 3.5: Only the tools in your function list are direct calls. Every name listed under `Pi tools callable in exec` (`bash`, `exec_command`, `apply_patch`, `read_enclosing`, and the rest) exists only inside `exec` as `await tools.<name>(...)`; never call such a name, or `tools.<name>`, as a direct tool, and never invent tool names such as `read_file`. Restricted cells have no `require`, `import`, `console`, or `fs`; emit output with `text(String(value))`. `await tools.exec_command({description, cmd})` returns an object: combined stdout and stderr are in `.output`, the exit status in `.exit_code` (or `.session_id` while still running); there is no `.stdout`, so reading it yields `undefined` and proves nothing about the command. `tools.apply_patch(patch)` takes one string: `*** Begin Patch`, then `*** Update File: <path>` (or `Add File` or `Delete File`), then `@@`, then lines prefixed with a space, `-`, or `+`, then `*** End Patch`. Follow any `[hint]` line in a tool result. After an error, read the message and change the call; after two failures of the same call, change approach instead of repeating it. When told to wrap up, answer from what you already have without calling tools. This model reasons only at off or high, so any lower role effort runs as high.
<!-- choco-pi:model-guidance:end -->
