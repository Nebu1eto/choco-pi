import type { ExtensionAPI, ToolDefinition, ToolExposure } from "@earendil-works/pi-coding-agent";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import {
  createToolSearchIndex,
  searchToolIndex,
  type ToolSearchEntry as IndexedToolSearchEntry,
  type ToolSearchNamespace,
} from "@choco-pi/shared/tool-search-index";
import { hostParams } from "./schema-bridge.ts";
import { toolCallSignature } from "@choco-pi/code-mode/tool-signature";
import { isBoundaryValue } from "@choco-pi/code-mode/runtime-values";
import { isInputSchemaDeclarable } from "./tool-search-declarable.ts";

export const TOOL_SEARCH_TOOL_NAME = "tool_search";
export const DEFAULT_TOOL_SEARCH_LIMIT = 8;
export const CODE_MODE_TOOL_NAME = "exec";

export const EXEC_DIRECT_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  "Agent",
  "get_subagent_result",
  "agent_message",
  "stop_subagent",
  "shell_start",
  "shell_read",
  "agent_browser",
]);

const NEVER_RETURNED: ReadonlySet<string> = new Set(["exec", "wait", TOOL_SEARCH_TOOL_NAME]);

export const DISABLED_TOOL_NAMES: ReadonlySet<string> = new Set<string>();

const FILE_TOOL_WORDS: ReadonlySet<string> = new Set([
  "read",
  "grep",
  "write",
  "edit",
  "cat",
  "file",
  "rg",
  "sed",
]);

function normalizeToken(token: string): string {
  return token
    .replace(/^[+-]+/, "")
    .replace(/^tools\./, "")
    .replace(/\(.*$/, "");
}

function stripQueryOperators(query: string): string {
  return query
    .trim()
    .split(/\s+/)
    .map(normalizeToken)
    .filter((token) => token.length > 0)
    .join(" ");
}

export interface NormalizedToolQuery {
  exact: string;
  terms: string[];
}

export function normalizeToolQuery(query: string): NormalizedToolQuery {
  const tokens = query
    .trim()
    .split(/\s+/)
    .map(normalizeToken)
    .filter((token) => token.length > 0);
  return {
    exact: tokens.join(" ").toLowerCase(),
    terms: [
      ...new Set(
        tokens.flatMap((token) =>
          token
            .normalize("NFC")
            .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
            .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
            .toLowerCase()
            .split(/[^\p{L}\p{N}]+/u)
            .filter((word) => word.length > 0),
        ),
      ),
    ],
  };
}

function compareNames(left: string, right: string): number {
  if (left < right) return -1;
  return left > right ? 1 : 0;
}

export function compactName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function editDistance(left: string, right: string): number {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
    const current = [leftIndex];
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
      current[rightIndex] = Math.min(
        (current[rightIndex - 1] ?? 0) + 1,
        (previous[rightIndex] ?? 0) + 1,
        (previous[rightIndex - 1] ?? 0) + (left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[right.length] ?? 0;
}

export function closeToolNames(requested: string, names: readonly string[], limit = 3): string[] {
  const wanted = compactName(normalizeToken(requested.trim()));
  if (wanted.length === 0) return [];
  const threshold = Math.max(2, Math.floor(wanted.length / 3));
  const ranked: Array<{ name: string; score: number }> = [];
  for (const name of new Set(names)) {
    const candidate = compactName(name);
    if (candidate === wanted) {
      ranked.push({ name, score: 0 });
      continue;
    }
    const distance = editDistance(wanted, candidate);
    if (distance <= threshold) ranked.push({ name, score: distance });
    else if (wanted.length >= 4 && candidate.includes(wanted))
      ranked.push({ name, score: threshold + 1 });
  }
  return ranked
    .sort((left, right) => left.score - right.score || compareNames(left.name, right.name))
    .slice(0, limit)
    .map(({ name }) => name);
}

export function firstSentence(description: string): string {
  const line = description.trim().split(/\r?\n/, 1)[0] ?? "";
  const sentence = line.split(/(?<=[.!?])\s/, 1)[0]?.trim() ?? "";
  return sentence.length > 160 ? sentence.slice(0, 159) + "…" : sentence;
}

type ToolInfoEntry = ReturnType<ExtensionAPI["getAllTools"]>[number];

const BRIDGED_BUILTIN_TOOL_NAMES: ReadonlySet<string> = new Set([
  "read",
  "grep",
  "bash",
  "powershell",
  "find",
  "ls",
]);

function outsideExecBridge(tool: ToolInfoEntry): boolean {
  const source = tool.sourceInfo;
  return (
    source.source === "sdk" ||
    (source.source === "builtin" &&
      source.path === "builtin:" + tool.name &&
      !BRIDGED_BUILTIN_TOOL_NAMES.has(tool.name))
  );
}

export type ToolSearchHost = Pick<
  ExtensionAPI,
  "getAllTools" | "getActiveTools" | "setActiveTools"
>;

export interface ToolSearchOptions {
  host: ToolSearchHost;
  isAvailable?: (name: string) => boolean;
  onActivate?: (names: readonly string[]) => void;
}

export interface ToolSearchEntry {
  name: string;
  description: string;
  call: string;
  namespace?: string;
}

export interface ToolSearchOutcome {
  mode: "code" | "normal";
  tools: ToolSearchEntry[];
  loaded: string[];
  output: string;
}

function isDeclaredExposure(exposure: ToolExposure | undefined): boolean {
  return exposure === undefined || exposure === "direct" || exposure === "model-only";
}

const CODE_MODE_FILE_NOTE =
  "In Code Mode, edit and write use tools.apply_patch; tools.read, tools.grep, and tools.exec_command are callable inside exec. Default to tools.ast_grep_search for code search (definitions, call sites, syntax patterns, symbols) rather than tools.grep or shell grep/rg; navigate and read code with tools.symbol_search, tools.lsp_navigation, tools.ast_grep_outline, tools.read_symbol, and tools.read_enclosing before whole-file reads; use tools.read and tools.grep for small files, plain-text, literal, log, config, or non-code searches.";
const CODE_MODE_EMPTY_GUIDANCE =
  "Pi tools are called as tools.<name>(...) inside exec, and ALL_TOOLS lists them; read and search files with tools.exec_command (rg, sed -n).";
const NORMAL_EMPTY_GUIDANCE =
  'Search with capability words, such as "session transcript", or an exact tool name.';

const EXEC_NATIVE_NAMES: ReadonlyMap<string, string> = new Map([["web_run", "web__run"]]);

function execCall(tool: ToolInfoEntry): string {
  const native = EXEC_NATIVE_NAMES.get(tool.name);
  const schema = isBoundaryValue(tool.parameters) ? tool.parameters : undefined;
  const signature = native ? undefined : toolCallSignature(tool.name, schema);
  return "tools." + (signature ?? (native ?? tool.name) + "(...)") + " inside exec";
}

function formatEntries(entries: readonly ToolSearchEntry[]): string {
  return entries
    .map((entry) => {
      const ns = entry.namespace !== undefined ? " [" + entry.namespace + "]" : "";
      return "- " + entry.name + ns + ": " + entry.call + " — " + entry.description;
    })
    .join("\n");
}

interface MutableIndexNamespace {
  name: string;
  aliases?: readonly string[];
  description?: string;
  instructions?: string;
}

interface MutableIndexEntry {
  name: string;
  description: string;
  parameters?: RuntimeValue;
  promptGuidelines?: readonly string[];
  namespace?: ToolSearchNamespace;
  exposure?: string;
}

function toIndexEntry(tool: ToolInfoEntry): IndexedToolSearchEntry {
  const entry: MutableIndexEntry = {
    name: tool.name,
    description: tool.description,
    exposure: tool.exposure,
  };
  if (isBoundaryValue(tool.parameters)) {
    entry.parameters = tool.parameters;
  }
  if (tool.promptGuidelines !== undefined && tool.promptGuidelines.length > 0) {
    entry.promptGuidelines = tool.promptGuidelines;
  }
  if (tool.namespace !== undefined) {
    const ns: MutableIndexNamespace = { name: tool.namespace.name };
    if (tool.namespace.aliases !== undefined) ns.aliases = tool.namespace.aliases;
    if (tool.namespace.description !== undefined) ns.description = tool.namespace.description;
    if (tool.namespace.instructions !== undefined) ns.instructions = tool.namespace.instructions;
    entry.namespace = ns;
  }
  return entry;
}

function rankCandidates(
  candidates: readonly ToolInfoEntry[],
  query: string,
  limit: number,
  namespace?: string,
): ToolInfoEntry[] {
  const byName = new Map<string, ToolInfoEntry>();
  for (const tool of candidates) {
    if (!byName.has(tool.name)) byName.set(tool.name, tool);
  }
  const index = createToolSearchIndex(candidates.map(toIndexEntry));
  const matches = searchToolIndex(
    index,
    stripQueryOperators(query),
    namespace !== undefined ? { limit, namespace } : { limit },
  );
  const ranked: ToolInfoEntry[] = [];
  for (const match of matches) {
    const tool = byName.get(match.name);
    if (tool !== undefined) ranked.push(tool);
  }
  return ranked;
}

function toResultEntry(tool: ToolInfoEntry, call: string): ToolSearchEntry {
  const entry: ToolSearchEntry = {
    name: tool.name,
    description: firstSentence(tool.description),
    call,
  };
  if (tool.namespace !== undefined) entry.namespace = tool.namespace.name;
  return entry;
}

function emptyResult(query: string, closeNames: readonly string[], guidance: string): string {
  const head = "No tools matched " + JSON.stringify(query.trim()) + ".";
  return closeNames.length > 0
    ? head + " Close names: " + closeNames.join(", ") + "."
    : head + " " + guidance;
}

type SearchPool = {
  query: string;
  limit: number;
  namespace: string | undefined;
  active: readonly string[];
  activeSet: ReadonlySet<string>;
  registered: ToolInfoEntry[];
};

function toolCount(count: number): string {
  return count + " tool" + (count === 1 ? "" : "s");
}

function codeModeSearch(pool: SearchPool, fileWords: boolean): ToolSearchOutcome {
  const { query, activeSet } = pool;
  const callable = pool.registered.filter(
    (tool) =>
      (!EXEC_DIRECT_ONLY_TOOL_NAMES.has(tool.name) && !outsideExecBridge(tool)) ||
      activeSet.has(tool.name),
  );
  const callFor = (tool: ToolInfoEntry): string =>
    EXEC_DIRECT_ONLY_TOOL_NAMES.has(tool.name) || outsideExecBridge(tool)
      ? "declared tool; call it directly"
      : execCall(tool);
  const matches = rankCandidates(callable, query, pool.limit, pool.namespace);
  const entries = matches.map((tool) => toResultEntry(tool, callFor(tool)));
  const lines =
    entries.length > 0
      ? ["Found " + toolCount(entries.length) + "; nothing was loaded:\n" + formatEntries(entries)]
      : [
          emptyResult(
            query,
            closeToolNames(
              query,
              callable.map((tool) => tool.name),
            ),
            CODE_MODE_EMPTY_GUIDANCE,
          ),
        ];
  if (fileWords) lines.push(CODE_MODE_FILE_NOTE);
  return { mode: "code", tools: entries, loaded: [], output: lines.join("\n") };
}

function loadedHeadline(loaded: readonly string[]): string {
  if (loaded.length === 0) return "No new tools were loaded; these are already available:\n";
  return "Loaded " + toolCount(loaded.length) + ". They are available from your next call:\n";
}

const EXEC_ONLY_HEADLINE = "No new tools were loaded:\n";

function execOnlyCall(tool: ToolInfoEntry): string {
  return "not loaded: model providers reject its input schema; call it only as " + execCall(tool);
}

function normalSearch(options: ToolSearchOptions, pool: SearchPool): ToolSearchOutcome {
  const { query, activeSet } = pool;
  const execOnly = new Set<string>();
  const candidates = pool.registered.filter((tool) => {
    if (activeSet.has(tool.name)) return true;
    const searchLoaded = tool.exposure === "deferred" || tool.exposure === "codemode";
    if (!searchLoaded && !isDeclaredExposure(tool.exposure)) return false;
    if (isInputSchemaDeclarable(tool.parameters)) return true;
    if (searchLoaded) execOnly.add(tool.name);
    return searchLoaded;
  });
  const matches = rankCandidates(candidates, query, pool.limit, pool.namespace);
  const loaded = matches
    .filter((tool) => !activeSet.has(tool.name) && !execOnly.has(tool.name))
    .map((tool) => tool.name);
  if (loaded.length > 0) {
    options.host.setActiveTools([...pool.active, ...loaded]);
    options.onActivate?.(loaded);
  }
  const loadedSet = new Set(loaded);
  const callFor = (tool: ToolInfoEntry): string => {
    if (execOnly.has(tool.name)) return execOnlyCall(tool);
    return loadedSet.has(tool.name) ? "loaded for your next call" : "already available";
  };
  const entries = matches.map((tool) => toResultEntry(tool, callFor(tool)));
  const onlyExecOnly = loaded.length === 0 && matches.some((tool) => execOnly.has(tool.name));
  const headline = onlyExecOnly ? EXEC_ONLY_HEADLINE : loadedHeadline(loaded);
  const output =
    entries.length > 0
      ? headline + formatEntries(entries)
      : emptyResult(
          query,
          closeToolNames(
            query,
            candidates.map((tool) => tool.name),
          ),
          NORMAL_EMPTY_GUIDANCE,
        );
  return { mode: "normal", tools: entries, loaded, output };
}

export function searchTools(
  options: ToolSearchOptions,
  query: string,
  limit: number,
  namespace?: string,
): ToolSearchOutcome {
  const { host } = options;
  const isAvailable = options.isAvailable ?? ((name: string) => !DISABLED_TOOL_NAMES.has(name));
  const active = host.getActiveTools();
  const activeSet = new Set(active);
  const registered = host
    .getAllTools()
    .filter(
      (tool) =>
        tool.exposure !== "hidden" && !NEVER_RETURNED.has(tool.name) && isAvailable(tool.name),
    );
  const pool: SearchPool = { query, limit, namespace, active, activeSet, registered };
  if (!activeSet.has(CODE_MODE_TOOL_NAME)) return normalSearch(options, pool);
  const fileWords = normalizeToolQuery(query).terms.some((term) => FILE_TOOL_WORDS.has(term));
  return codeModeSearch(pool, fileWords);
}

export const TOOL_SEARCH_DESCRIPTION =
  "Find tools by name or capability, including Pi tools callable as tools.<name> inside exec. In Code Mode it only lists matches; otherwise it loads them for your next call.";

const toolSearchParameters = hostParams(
  obj({
    query: str({ description: "Tool name or capability words." }),
    limit: opt(num({ description: "Maximum tools to return; defaults to 8." })),
    namespace: opt(str({ description: "Optional tool namespace name or alias to filter by." })),
  }),
);

export function createToolSearchToolDefinition(
  options: ToolSearchOptions,
): ToolDefinition<typeof toolSearchParameters, ToolSearchOutcome> {
  return {
    name: TOOL_SEARCH_TOOL_NAME,
    label: "Search tools",
    description: TOOL_SEARCH_DESCRIPTION,
    promptSnippet: "Find tools by name or capability",
    parameters: toolSearchParameters,
    exposure: "model-only",
    defaultActive: false,
    reachesTools: () => "all",
    execute(_toolCallId, { query, limit, namespace }) {
      return new Promise((resolve) => {
        if (query.trim() === "") throw new Error("query must not be empty");
        const max = limit ?? DEFAULT_TOOL_SEARCH_LIMIT;
        if (!Number.isInteger(max) || max <= 0) throw new Error("limit must be a positive integer");
        const outcome = searchTools(options, query, max, namespace);
        resolve({ content: [{ type: "text", text: outcome.output }], details: outcome });
      });
    },
  };
}
