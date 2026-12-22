import {
  selectToolsWithinBudget,
  type ToolSearchNamespace,
} from "@choco-pi/shared/tool-search-index";
import type {
  CodeModeToolDefinition,
  CodeModeToolMetadata,
  CustomToolDefinition,
  ProgrammaticCodeModeToolDefinition,
} from "./types.ts";
import { isBoundaryValue } from "../../adapter/runtime-values.ts";
import { CATALOG_TOOL_NAME } from "./catalog-tool-name.ts";
import { toolCallSignature } from "./tool-signature.ts";

export const DEFAULT_INLINE_TOKEN_BUDGET = 0;

/** Options controlling `<code_mode_tools>` prompt budgeting and loadout mode. */
export interface BuildCodeModeToolsPromptOptions {
  inlineBudget?: number;
  mode?: "on" | "only";
}

export const CODE_MODE_DEFAULT_ROUTING =
  "Use code mode by default for bounded tool workflows; use one exec block per coherent step, not one wrapper per call";
export const CODE_MODE_DIRECT_EXCEPTIONS =
  "Use direct tools only for approvals, native artifacts, citations, one decision-gating result, or capabilities unavailable in code mode";

const CODE_MODE_RUNTIME_CONTRACTS = [
  "notify(value) rejects empty or whitespace-only text; guard before calling.",
  "Only exposed tools are callable via tools.<name>; direct-only Pi tools must be called outside exec. ALL_TOOLS.direct_only names them.",
].join("\n");

export const EXEC_DESCRIPTION = [
  "Run JavaScript source only (no JSON or fences). Restricted cells: fresh JS per call with console.* and top-level return; no Deno, imports, Node, filesystem/network, or browser globals. Notebook cells: persistent Deno TypeScript with imports and Web APIs.",
  "await tools.<name>(args) calls your offered tools and those in <code_mode_tools>, which also holds routing guidance. Only exposed tools are callable via tools.<name>; direct-only Pi tools must be called outside exec. Before first use, return await api(...) for TypeScript signatures: a tool in any spelling, a namespace, or { query, namespace? }; ask for all at once.",
  "Output: return a value or text(value); text(value) and notify(value) EMIT output and return nothing, so never nest them. notify(value) rejects empty or whitespace-only text; guard before calling. Also image(), exit(), ALL_TOOLS, store(key, value)/load(key) across cells on this branch, and models.classify()/models.generateImages() (check stopReason; they do not throw).",
  'Optional first lines: // @description: short intent; // @exec: {"yield_time_ms":10000,"max_output_tokens":1000} (defaults 30000 ms/10000 tokens). A running cell yields a cell_id; resume it with wait (max 300000 ms per wait).',
].join("\n");

export const WAIT_DESCRIPTION =
  "Resume or terminate a yielded exec JavaScript cell in this session. Restricted cells retain state only while that yielded cell lives; notebook cells resume persistent shared Deno state. Cell IDs do not survive restart; exec_command session IDs belong to write_stdin.";

const BUNDLED_TOOLS_HEADING = "Tools available in exec:";
const CUSTOM_TOOLS_HEADING = "Configured custom tools:";
const DEFERRED_CUSTOM_TOOLS_GUIDANCE = "Deferred custom tools: find by name in ALL_TOOLS";
const BRIDGED_TOOLS_HEADING = "Pi tools callable in exec";
const BRIDGED_TOOLS_LOOKUP = 'api("<name>") shows signatures';
const NAMESPACES_HEADING =
  'Namespaces of tools callable in exec; a namespace is not a tool, api("<namespace>") shows its tools:';
const DEFERRED_BRIDGED_TOOLS_GUIDANCE =
  'More deferred Pi tools are callable in exec; api({ query: "what you want to do" }) finds them.';
const NAMESPACE_LINES_CHARS = 4096;
const CUSTOM_TOOL_DOCUMENTATION_MARKER = "To create or edit a custom tool, read";
const CUSTOM_TOOLS_GUIDANCE = "Prefer custom tools for command-backed capabilities";
const CODE_MODE_PROMPT_START = "<code_mode_tools>";
const CODE_MODE_PROMPT_END = "</code_mode_tools>";
const BRIDGED_SUMMARY_WORD_LIMIT = 8;
const CODE_MODE_FILE_TOOLS =
  "In Code Mode, edit and write use tools.apply_patch; tools.read and tools.grep are callable inside exec.";
const CODE_MODE_AST_GREP_GUIDANCE =
  "Code search: default to tools.ast_grep_search when searching source code (definitions, call sites, syntax patterns, symbols) rather than tools.grep or shell grep/rg via tools.exec_command; use tools.grep only for plain-text, literal, log, config, or non-code searches.";
const CODE_NAVIGATION_TOOLS = [
  "symbol_search",
  "ast_grep_outline",
  "read_symbol",
  "read_enclosing",
  "lsp_navigation",
];
const GREP_AST_GREP_QUALIFIER = " (plain-text/non-code only; use ast_grep_search for code)";
const CODE_MODE_TOOL_SEARCH = "tool_search finds Pi tools callable as tools.<name>.";
const CODE_MODE_ROUTING_GUIDANCE = [
  `Composition: ${CODE_MODE_DEFAULT_ROUTING}.`,
  "Parallelize only independent calls; sequence dependent work. Preserve Promise.allSettled failures instead of hiding them.",
  `${CODE_MODE_DIRECT_EXCEPTIONS}. Look up unfamiliar tools with api() before first use; never dump ALL_TOOLS.`,
  "UI refs are not file paths. Never repeat writes or keep cells alive only to poll.",
  'For text containing backticks or ${...}, build an array of quoted lines joined by "\\n" instead of String.raw or a template literal.',
  "Long commands: keep the default yield_time_ms, resume the returned session_id with write_stdin, and when progress matters avoid pipes that buffer until exit (`| tail`, `| sort`); bound exec_command size with max_output_tokens or a log file instead. No code-mode wait exceeds 5 minutes; run work expected to take longer through direct-only shell_start and read it with direct-only shell_read (call both natively outside exec, never via tools.*). A shell_start command must keep stdout and stderr unredirected (use `| tee file` for a copy): the manager captures both streams and the Shells viewer shows them live.",
  CODE_MODE_RUNTIME_CONTRACTS,
].join("\n");

function buildCapabilityGuidance(tools: CodeModeToolDefinition[]): string {
  const names = new Set(tools.map((tool) => tool.name));
  const hasFileTools = names.has("read") || names.has("grep");
  const fileToolsNote = hasFileTools ? CODE_MODE_FILE_TOOLS : "";
  const discoveryParts = [
    fileToolsNote,
    names.has("tool_search") ? CODE_MODE_TOOL_SEARCH : "",
  ].filter(Boolean);
  const discovery = discoveryParts.join(" ");
  const lines = [CODE_MODE_ROUTING_GUIDANCE];
  if (discovery) lines.push(discovery);
  if (names.has("ast_grep_search")) lines.push(CODE_MODE_AST_GREP_GUIDANCE);
  const navigation = CODE_NAVIGATION_TOOLS.filter((name) => names.has(name));
  if (navigation.length) {
    const dumpClause = names.has("exec_command")
      ? " or dumping source files via tools.exec_command (cat/sed/head/tail)"
      : "";
    lines.push(
      `Code navigation: for large or unfamiliar source files (over ~150 lines), use ${navigation.map((name) => `tools.${name}`).join(", ")} instead of paging whole files with tools.read${dumpClause}; use tools.read or tools.grep for small files, configs, docs, or when semantic tools fail.`,
    );
  }
  if (names.has("read_text")) {
    lines.push(
      "read_text reads observed UI text by reference; it is not a filesystem reader. Read files with an available exec_command or a direct read outside code mode, as capabilities permit.",
    );
  }
  return lines.join("\n");
}

const READ_ONLY_EXAMPLES = new Map<string, string>([
  ["module_report", 'tools.module_report({path: "src/example.ts", view: "summary"})'],
  ["symbol_search", 'tools.symbol_search({query: "target symbol", limit: 5})'],
  ["lsp_diagnostics", 'tools.lsp_diagnostics({path: "src/example.ts", severity: "error"})'],
]);

const SEMANTIC_EXAMPLES = new Map<string, string>([
  ["symbol_search", 'tools.symbol_search({query:"target symbol",limit:5})'],
  ["ast_grep_outline", 'tools.ast_grep_outline({paths:["src/example.ts"]})'],
  [
    "ast_grep_search",
    'tools.ast_grep_search({lang:"typescript",pattern:"targetCall($ARG)",paths:["src"]})',
  ],
]);
const LIST_FILES_EXAMPLE = 'tools.exec_command({description:"List files",cmd:"rg --files"})';

function buildCapabilityExample(tools: CodeModeToolDefinition[]): string {
  const names = new Set(tools.map((tool) => tool.name));
  const semantic = [...SEMANTIC_EXAMPLES]
    .filter(([name]) => names.has(name))
    .slice(0, 2)
    .map(([, call]) => call);
  if (semantic.length && names.has("exec_command")) {
    const calls = semantic.length < 2 ? [LIST_FILES_EXAMPLE, ...semantic] : semantic;
    return `Pattern: text(await Promise.all([${calls.join(",")}]))`;
  }
  if (names.has("exec_command"))
    return 'Pattern: text(await Promise.all([tools.exec_command({description:"List files",cmd:"rg --files"}),tools.exec_command({description:"Find TODOs",cmd:"rg -n TODO"})]))';
  const calls = [...READ_ONLY_EXAMPLES]
    .filter(([name]) => names.has(name))
    .slice(0, 2)
    .map(([, call]) => call);
  if (calls.length < 2) return "";
  return `Pattern: const outcomes = await Promise.allSettled([${calls.join(", ")}]); text(JSON.stringify(outcomes.map((outcome) => outcome.status === "fulfilled" ? outcome : {status: "rejected", reason: String(outcome.reason)})))`;
}

const COMPACT_BUNDLED_TOOL_USAGE = new Map([
  [
    "apply_patch",
    "await tools.apply_patch(patch) // single string: Begin/End Patch; Add File (+ every line)/Update/Delete File; ordered hunks",
  ],
  [
    "exec_command",
    "await tools.exec_command({description, cmd, workdir?, tty?, yield_time_ms?, max_output_tokens?}) // description: 3-7 words",
  ],
  [
    "web__run",
    "await tools.web__run({search_query?, image_query?, open?, click?, find?, response_length?}) // cite result URLs, not internal refs",
  ],
  [
    "web_run",
    "await tools.web__run({search_query?: [{q, recency?, domains?}], image_query?: [{q}], open?: [{ref_id, lineno?}], click?: [{ref_id, id}], find?: [{ref_id, pattern}], response_length?}) // refs from web__run; final answers cite result URLs; never emit internal turn… or cite… citation artifacts",
  ],
  [
    "write_stdin",
    "await tools.write_stdin({session_id, chars?, yield_time_ms?, max_output_tokens?})",
  ],
]);

function isConfiguredCustomTool(tool: CodeModeToolDefinition): tool is CustomToolDefinition {
  return "command" in tool;
}

function isHiddenTool(tool: CodeModeToolDefinition): boolean {
  if (tool.name === CATALOG_TOOL_NAME) return true;
  return !isConfiguredCustomTool(tool) && tool.exposure === "hidden";
}

function bridgedToolCall(tool: CodeModeToolDefinition): string {
  if (isConfiguredCustomTool(tool)) return tool.name;
  const schema = isBoundaryValue(tool.inputSchema) ? tool.inputSchema : undefined;
  return toolCallSignature(tool.name, schema, true) ?? tool.name;
}

function renderBridgedToolLine(
  tool: ProgrammaticCodeModeToolDefinition,
  hasAstGrep = false,
): string {
  const promptSummary = tool.summary?.trim() ?? "";
  const descriptionSummary = tool.description?.split(/(?<=[.!?])(?:\s|$)/, 1)[0]?.trim() ?? "";
  const summary = promptSummary || descriptionSummary || "Deferred Pi tool";
  const words = summary.split(/\s+/).filter(Boolean);
  const boundedSummary =
    words.length > BRIDGED_SUMMARY_WORD_LIMIT
      ? `${words.slice(0, BRIDGED_SUMMARY_WORD_LIMIT).join(" ")}…`
      : words.join(" ");
  const qualifier = hasAstGrep && tool.name === "grep" ? GREP_AST_GREP_QUALIFIER : "";
  return `${bridgedToolCall(tool)}: ${boundedSummary}${qualifier}`;
}

function collectToolGuidelines(tool: ProgrammaticCodeModeToolDefinition): string[] {
  if (!tool.promptGuidelines || tool.promptGuidelines.length === 0) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const guideline of tool.promptGuidelines) {
    const trimmed = guideline.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function shouldEmitInlineGuidelines(
  tool: ProgrammaticCodeModeToolDefinition,
  mode: "on" | "only" | undefined,
): boolean {
  return mode === "only" || tool.exposure === "codemode";
}

function renderBridgedToolEntry(
  tool: ProgrammaticCodeModeToolDefinition,
  mode: "on" | "only" | undefined,
  hasAstGrep = false,
): string {
  const baseLine = renderBridgedToolLine(tool, hasAstGrep);
  if (!shouldEmitInlineGuidelines(tool, mode)) return baseLine;
  const guidelines = collectToolGuidelines(tool);
  if (guidelines.length === 0) return baseLine;
  return `${baseLine}\n${guidelines.map((guideline) => `  - ${guideline}`).join("\n")}`;
}

function namespaceSummary(description: string | undefined, perLine: number): string {
  const whole = description?.trim().replace(/\s+/g, " ") ?? "";
  if (whole.length <= perLine) return whole;
  return perLine > 1 ? `${whole.slice(0, perLine - 1).trimEnd()}…` : "";
}

function buildNamespaceLines(tools: readonly ProgrammaticCodeModeToolDefinition[]): string[] {
  const namespaces = new Map<string, ToolSearchNamespace>();
  for (const tool of tools) {
    if (tool.namespace !== undefined && !namespaces.has(tool.namespace.name))
      namespaces.set(tool.namespace.name, tool.namespace);
  }
  if (namespaces.size === 0) return [];
  const sorted = [...namespaces.values()].sort((left, right) =>
    left.name.localeCompare(right.name),
  );
  const nameChars = sorted.reduce((chars, namespace) => chars + namespace.name.length + 3, 0);
  const perLine = Math.floor((NAMESPACE_LINES_CHARS - nameChars) / sorted.length) - 2;
  return [
    NAMESPACES_HEADING,
    ...sorted.map((namespace) => {
      const summary = namespaceSummary(namespace.description, perLine);
      return summary === "" ? `- ${namespace.name}` : `- ${namespace.name}: ${summary}`;
    }),
  ];
}

function isHiddenByOnlyMode(
  tool: ProgrammaticCodeModeToolDefinition,
  options: BuildCodeModeToolsPromptOptions | undefined,
): boolean {
  return options?.mode === "only" && tool.exposure === "direct";
}

function byToolName(
  left: ProgrammaticCodeModeToolDefinition,
  right: ProgrammaticCodeModeToolDefinition,
): number {
  return left.name.localeCompare(right.name);
}

function buildToolListing(
  declared: readonly ProgrammaticCodeModeToolDefinition[],
  unlisted: readonly string[],
  renderEntry: (tool: ProgrammaticCodeModeToolDefinition) => string,
): string[] {
  if (declared.length === 0) {
    return unlisted.length > 0
      ? [`${BRIDGED_TOOLS_HEADING} (${BRIDGED_TOOLS_LOOKUP}): ${unlisted.join(", ")}`]
      : [];
  }
  const lines = [
    `${BRIDGED_TOOLS_HEADING} (${BRIDGED_TOOLS_LOOKUP}):`,
    ...declared.map(renderEntry),
  ];
  if (unlisted.length > 0) lines.push(`Also callable in exec: ${unlisted.join(", ")}`);
  return lines;
}

function buildInlineGuidelinesSection(
  tools: readonly ProgrammaticCodeModeToolDefinition[],
): string {
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const tool of [...tools].sort((left, right) => left.name.localeCompare(right.name))) {
    if (!tool.promptGuidelines || tool.promptGuidelines.length === 0) continue;
    for (const guideline of tool.promptGuidelines) {
      const trimmed = guideline.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      lines.push(`- ${tool.name}: ${trimmed}`);
    }
  }
  if (lines.length === 0) return "";
  return `Tool guidelines:\n${lines.join("\n")}`;
}

export function formatCodeModeToolHelp(tool: CodeModeToolMetadata): string {
  return [
    `Usage: ${tool.usage}`,
    tool.description,
    tool.output ? `Output: ${tool.output}` : undefined,
  ]
    .filter(Boolean)
    .join("\n");
}

function buildUsageSection(
  heading: string,
  tools: CodeModeToolMetadata[],
  compactBundledUsage = false,
): string {
  if (tools.length === 0) return "";
  return `${heading}\n${[...tools]
    .sort((left, right) => left.name.localeCompare(right.name))
    .map(
      (tool) =>
        `- ${compactBundledUsage ? (COMPACT_BUNDLED_TOOL_USAGE.get(tool.name) ?? tool.usage) : tool.usage}`,
    )
    .join("\n")}`;
}

/** Render bridged Pi tools: declarations within the token budget (always for tools `"only"` mode hides), the names of the rest, and one line per namespace. */
export function buildBridgedToolsLine(
  tools: CodeModeToolDefinition[],
  options?: BuildCodeModeToolsPromptOptions,
): string {
  const bridgedTools = tools.filter(
    (tool): tool is ProgrammaticCodeModeToolDefinition =>
      !isConfiguredCustomTool(tool) && !isHiddenTool(tool) && tool.deferLoading,
  );
  if (bridgedTools.length === 0) return "";
  const hasAstGrep = tools.some((tool) => !isHiddenTool(tool) && tool.name === "ast_grep_search");
  const hiddenByOnly = bridgedTools.filter((tool) => isHiddenByOnlyMode(tool, options));
  const inlineCandidates = bridgedTools.filter(
    (tool) => tool.exposure !== "deferred" && !isHiddenByOnlyMode(tool, options),
  );
  const budget = options?.inlineBudget ?? DEFAULT_INLINE_TOKEN_BUDGET;
  const renderEntry = (tool: ProgrammaticCodeModeToolDefinition) =>
    renderBridgedToolEntry(tool, options?.mode, hasAstGrep);
  const { included, omitted } = selectToolsWithinBudget(inlineCandidates, renderEntry, budget);
  const declared = [...hiddenByOnly, ...included].sort(byToolName);
  const unlisted = omitted
    .filter((tool) => tool.namespace === undefined)
    .sort(byToolName)
    .map((tool) => tool.name);
  const hasUnnamespacedDeferred = bridgedTools.some(
    (tool) => tool.exposure === "deferred" && tool.namespace === undefined,
  );
  return [
    ...buildToolListing(declared, unlisted, renderEntry),
    ...buildNamespaceLines(bridgedTools),
    ...(hasUnnamespacedDeferred ? [DEFERRED_BRIDGED_TOOLS_GUIDANCE] : []),
  ].join("\n");
}

/** Build the `<code_mode_tools>` system prompt section with budget-aware inline listing and deferred-namespace summary. */
export function buildCodeModeToolsPrompt(
  tools: CodeModeToolDefinition[],
  documentationPath?: string,
  _existingPrompt = "",
  options?: BuildCodeModeToolsPromptOptions,
): string {
  const visibleTools = tools.filter((tool) => !isHiddenTool(tool));
  const bundled = visibleTools.filter(
    (tool): tool is ProgrammaticCodeModeToolDefinition =>
      !isConfiguredCustomTool(tool) && !tool.deferLoading,
  );
  const custom = visibleTools.filter(isConfiguredCustomTool);
  const promotedCustom = custom.filter((tool) => !tool.deferLoading);
  const bridgedLine = buildBridgedToolsLine(visibleTools, options);
  const deferredToolCount = visibleTools.filter((tool) => tool.deferLoading).length;
  const bundledWithGuidelines = bundled.filter((tool) =>
    shouldEmitInlineGuidelines(tool, options?.mode),
  );
  const guidelinesSection = buildInlineGuidelinesSection(bundledWithGuidelines);
  const sections = [
    buildUsageSection(BUNDLED_TOOLS_HEADING, bundled, true),
    [
      buildCapabilityGuidance(visibleTools),
      deferredToolCount <= 20 ? buildCapabilityExample(visibleTools) : "",
    ]
      .filter(Boolean)
      .join("\n"),
    bridgedLine || undefined,
    guidelinesSection || undefined,
    buildUsageSection(CUSTOM_TOOLS_HEADING, promotedCustom),
    custom.some((tool) => tool.deferLoading) ? DEFERRED_CUSTOM_TOOLS_GUIDANCE : undefined,
    documentationPath && custom.length > 0
      ? `${CUSTOM_TOOL_DOCUMENTATION_MARKER} ${documentationPath} for custom-tool authoring only; never for discovery`
      : undefined,
    custom.length > 0 ? CUSTOM_TOOLS_GUIDANCE : undefined,
  ].filter(Boolean);
  return sections.join("\n");
}

export function injectCodeModeToolsPrompt(
  systemPrompt: string,
  tools: CodeModeToolDefinition[],
  documentationPath?: string,
  options?: BuildCodeModeToolsPromptOptions,
): string {
  const start = systemPrompt.indexOf(CODE_MODE_PROMPT_START);
  const end = start === -1 ? -1 : systemPrompt.indexOf(CODE_MODE_PROMPT_END, start);
  const basePrompt =
    start !== -1 && end !== -1
      ? `${systemPrompt.slice(0, start).trimEnd()}${systemPrompt.slice(end + CODE_MODE_PROMPT_END.length)}`
      : systemPrompt;
  const section = buildCodeModeToolsPrompt(tools, documentationPath, basePrompt, options);
  if (!section) return systemPrompt;
  const markers = ["\nCurrent shell:", "\nCurrent date:"]
    .map((marker) => basePrompt.indexOf(marker))
    .filter((index) => index !== -1);
  const insertAt = markers.length > 0 ? Math.min(...markers) : basePrompt.length;
  return `${basePrompt.slice(0, insertAt).trimEnd()}\n\n${CODE_MODE_PROMPT_START}\n${section}\n${CODE_MODE_PROMPT_END}${basePrompt.slice(insertAt)}`;
}

export interface ReplacedCodeModeToolsPrompt {
  systemPrompt: string;
  section: string;
}

export function replaceCodeModeToolsPrompt(
  systemPrompt: string,
  previousSection: string | undefined,
  nextTools: CodeModeToolDefinition[],
  documentationPath?: string,
  options?: BuildCodeModeToolsPromptOptions,
): ReplacedCodeModeToolsPrompt {
  const hasPrevious = Boolean(previousSection && systemPrompt.includes(previousSection));
  const basePrompt = hasPrevious ? systemPrompt.replace(previousSection!, "") : systemPrompt;
  const section = buildCodeModeToolsPrompt(nextTools, documentationPath, basePrompt, options);
  return {
    systemPrompt: hasPrevious
      ? systemPrompt.replace(previousSection!, section)
      : injectCodeModeToolsPrompt(systemPrompt, nextTools, documentationPath, options),
    section,
  };
}
