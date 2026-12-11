import type { ToolLoadout } from "@earendil-works/pi-coding-agent";
import { arr, compile, lit, num, obj, opt, str, union, unknown } from "@earendil-works/pi-schema";
import {
  createToolSearchIndex,
  describeIndexedNamespace,
  describeIndexedTool,
  searchToolIndex,
  type ToolSearchIndex,
  type ToolSearchNamespace,
  type ToolSearchEntry,
  type ToolSearchOptions,
} from "@choco-pi/shared/tool-search-index";
import {
  conditionalProperties,
  isBoundaryValue,
  isJsonObject,
} from "../../adapter/runtime-values.ts";
import { isString } from "../../value-guards.ts";
import type { BoundaryValue } from "../boundary.ts";
import { answerApi, type ApiCatalog, type ApiTool } from "./codemode-api.ts";
import { BRIDGE_EXCLUDED_TOOLS, UI_TOOL_NAMES } from "./registered-tool-bridge.ts";
import { maskJavaScriptCommentsAndStrings } from "./tool-source.ts";
import type {
  CodeModeToolDefinition,
  CustomToolDefinition,
  ProgrammaticCodeModeToolDefinition,
} from "./types.ts";

/** Internal hidden delegate tool name backing `api`, `searchTools`, `describeTool`, and `describeNamespace`. */
export const CATALOG_TOOL_NAME = "__pi_catalog";

const DISCOVERY_GLOBALS: ReadonlySet<string> = new Set([
  "api",
  "searchTools",
  "describeTool",
  "describeNamespace",
  "ALL_TOOLS",
]);
const CALLED_DISCOVERY_GLOBALS: ReadonlySet<string> = new Set(["api"]);
const ALWAYS_DECLARED_TOOLS: ReadonlySet<string> = new Set(["exec", "wait", "tool_search"]);
const EDIT_WRITE_TOOLS: ReadonlySet<string> = new Set(["edit", "write"]);
const TOKEN_PATTERN = /[A-Za-z_$][A-Za-z0-9_$]*|\?\.|\.\.\.|[()[\]{}.,:;=?]/g;
const IDENTIFIER_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

const CatalogRequestSchema = union([
  obj({
    action: lit("search"),
    query: str(),
    limit: opt(num()),
    namespace: opt(str()),
  }),
  obj({
    action: lit("describe_tool"),
    name: str(),
  }),
  obj({
    action: lit("describe_namespace"),
    name: str(),
  }),
  obj({
    action: lit("api"),
    args: arr(unknown()),
  }),
]);

const catalogRequestValidator = compile(CatalogRequestSchema);

interface MaskedToken {
  readonly value: string;
  readonly start: number;
  readonly end: number;
}

function isCustomTool(tool: CodeModeToolDefinition): tool is CustomToolDefinition {
  return "command" in tool;
}

function isDiscoverableTool(tool: CodeModeToolDefinition): boolean {
  if (tool.name === CATALOG_TOOL_NAME) return false;
  return isCustomTool(tool) || tool.exposure !== "hidden";
}

function toSearchEntries(tools: readonly CodeModeToolDefinition[]): ToolSearchEntry[] {
  const entries: ToolSearchEntry[] = [];
  for (const tool of tools) {
    if (!isDiscoverableTool(tool)) continue;
    const base = {
      name: tool.name,
      description: tool.description ?? tool.summary ?? "",
      ...conditionalProperties(tool.summary !== undefined, { summary: tool.summary }),
    };
    if (isCustomTool(tool)) {
      entries.push(base);
      continue;
    }
    entries.push({
      ...base,
      ...conditionalProperties(isBoundaryValue(tool.inputSchema), {
        parameters: isBoundaryValue(tool.inputSchema) ? tool.inputSchema : undefined,
      }),
      ...conditionalProperties(tool.outputSchema !== undefined, {
        outputSchema: tool.outputSchema,
      }),
      ...conditionalProperties(tool.promptGuidelines !== undefined, {
        promptGuidelines: tool.promptGuidelines,
      }),
      ...conditionalProperties(tool.namespace !== undefined, { namespace: tool.namespace }),
      ...conditionalProperties(tool.exposure !== undefined, { exposure: tool.exposure }),
    });
  }
  return entries;
}

function toApiTool(tool: CodeModeToolDefinition): ApiTool {
  const description = tool.description ?? tool.summary ?? "";
  if (isCustomTool(tool)) {
    const output = tool.output?.trim() ?? "";
    return {
      name: tool.name,
      description: output === "" ? description : `${description.trim()}\n\nOutput: ${output}`,
      usage: tool.usage,
    };
  }
  const guidelines = (tool.promptGuidelines ?? [])
    .map((guideline) => guideline.trim())
    .filter((guideline) => guideline !== "")
    .map((guideline) => `- ${guideline}`);
  return {
    name: tool.name,
    description:
      guidelines.length > 0 ? `${description.trim()}\n\n${guidelines.join("\n")}` : description,
    usage: tool.usage,
    inputSchema:
      tool.kind === "function" && isJsonObject(tool.inputSchema) ? tool.inputSchema : undefined,
    outputSchema: tool.outputSchema,
    namespace: tool.namespace,
  };
}

function toApiCatalog(
  tools: readonly CodeModeToolDefinition[],
  index: ToolSearchIndex,
): ApiCatalog {
  const discoverable = tools.filter(isDiscoverableTool).map(toApiTool);
  const namespaces = new Map<string, ToolSearchNamespace>();
  for (const tool of discoverable) {
    if (tool.namespace !== undefined && !namespaces.has(tool.namespace.name))
      namespaces.set(tool.namespace.name, tool.namespace);
  }
  return { tools: discoverable, namespaces: [...namespaces.values()], index };
}

/** Single-line preamble exposing `api`, `searchTools`, `describeTool`, and `describeNamespace` via `tools["__pi_catalog"]`. */
export function catalogGlobalPreamble(): string {
  const key = JSON.stringify(CATALOG_TOOL_NAME);
  return `globalThis.api=(...args)=>globalThis.tools[${key}]({action:"api",args});globalThis.searchTools=(query,options)=>globalThis.tools[${key}]({action:"search",query,limit:options?.limit,namespace:options?.namespace});globalThis.describeTool=(name)=>globalThis.tools[${key}]({action:"describe_tool",name});globalThis.describeNamespace=(name)=>globalThis.tools[${key}]({action:"describe_namespace",name});`;
}

/** Build the hidden `__pi_catalog` delegate tool serving `api()`, BM25 search, and tool/namespace descriptions. */
export function catalogBridgeToolDefinition(
  getTools: () => readonly CodeModeToolDefinition[],
): ProgrammaticCodeModeToolDefinition {
  return {
    name: CATALOG_TOOL_NAME,
    label: CATALOG_TOOL_NAME,
    usage: `await tools[${JSON.stringify(CATALOG_TOOL_NAME)}](request)`,
    description:
      "Internal catalog discovery delegate for api, searchTools, describeTool, and describeNamespace.",
    deferLoading: true,
    exposure: "hidden",
    kind: "function",
    inputSchema: { type: "object", additionalProperties: true },
    invoke(input) {
      return new Promise<BoundaryValue>((resolve) => {
        resolve(answerCatalogRequest(input, getTools));
      });
    },
  };
}

function answerCatalogRequest(
  input: BoundaryValue,
  getTools: () => readonly CodeModeToolDefinition[],
): BoundaryValue {
  if (!catalogRequestValidator.check(input)) {
    const firstError = catalogRequestValidator.errors(input)[0]?.message ?? "schema mismatch";
    throw new Error(`Invalid ${CATALOG_TOOL_NAME} request: ${firstError}`);
  }
  const request = input;
  const tools = getTools();
  const index = createToolSearchIndex(toSearchEntries(tools));
  if (request.action === "api") return answerApi(toApiCatalog(tools, index), request.args);
  if (request.action === "search") {
    const options: ToolSearchOptions = {
      ...conditionalProperties(request.limit !== undefined, { limit: request.limit }),
      ...conditionalProperties(request.namespace !== undefined, {
        namespace: request.namespace,
      }),
    };
    return searchToolIndex(index, request.query, options);
  }
  if (request.action === "describe_tool") {
    return describeIndexedTool(index, request.name) ?? null;
  }
  return describeIndexedNamespace(index, request.name) ?? null;
}

function tokenizeMasked(masked: string): MaskedToken[] {
  const tokens: MaskedToken[] = [];
  for (const match of masked.matchAll(TOKEN_PATTERN)) {
    const value = match[0];
    const start = match.index;
    tokens.push({ value, start, end: start + value.length });
  }
  return tokens;
}

function isGlobalThisReference(tokens: readonly MaskedToken[], index: number): boolean {
  if (tokens[index]?.value !== "globalThis") return false;
  const previous = tokens[index - 1]?.value;
  return previous !== "." && previous !== "?.";
}

function isPropertyPosition(tokens: readonly MaskedToken[], index: number): boolean {
  const previous = tokens[index - 1]?.value;
  if (previous === "." || previous === "?.") {
    return !isGlobalThisReference(tokens, index - 2);
  }
  const next = tokens[index + 1]?.value;
  if (next === ":" && (previous === "{" || previous === ",")) return true;
  return false;
}

function isBindingDeclaration(tokens: readonly MaskedToken[], index: number): boolean {
  const previous = tokens[index - 1]?.value;
  return (
    previous === "const" ||
    previous === "let" ||
    previous === "var" ||
    previous === "function" ||
    previous === "class"
  );
}

function decodeStaticStringLiteral(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length < 2) return undefined;
  const quote = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  if (quote !== last) return undefined;
  if (quote === '"') {
    if (!/^"(?:[^"\\\r\n]|\\.)*"$/.test(trimmed)) return undefined;
    try {
      const value: unknown = JSON.parse(trimmed);
      return isString(value) ? value : undefined;
    } catch {
      return undefined;
    }
  }
  if (quote === "'") {
    if (!/^'(?:[^'\\\r\n]|\\.)*'$/.test(trimmed)) return undefined;
    const inner = trimmed
      .slice(1, -1)
      .replace(/\\'/g, "'")
      .replace(/(?<!\\)"/g, '\\"');
    try {
      const value: unknown = JSON.parse(`"${inner}"`);
      return isString(value) ? value : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function findMatchingBracket(tokens: readonly MaskedToken[], openIndex: number): number {
  let depth = 0;
  for (let index = openIndex; index < tokens.length; index += 1) {
    const value = tokens[index]?.value;
    if (value === "[") depth += 1;
    else if (value === "]") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function findMatchingOpenBrace(tokens: readonly MaskedToken[], closeIndex: number): number {
  let depth = 0;
  for (let index = closeIndex; index >= 0; index -= 1) {
    const value = tokens[index]?.value;
    if (value === "}") depth += 1;
    else if (value === "{") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

const NESTING_OPENERS: ReadonlySet<string> = new Set(["{", "[", "("]);
const NESTING_CLOSERS: ReadonlySet<string> = new Set(["}", "]", ")"]);

interface DestructuringScan {
  readonly tokens: readonly MaskedToken[];
  readonly source: string;
  readonly openIndex: number;
  readonly names: string[];
  innerDepth: number;
  expectingKey: boolean;
}

function extractDestructuredToolNames(
  tokens: readonly MaskedToken[],
  toolsIndex: number,
  source: string,
): string[] | "all" | undefined {
  if (tokens[toolsIndex - 1]?.value !== "=") return undefined;
  if (tokens[toolsIndex - 2]?.value !== "}") return undefined;
  const openIndex = findMatchingOpenBrace(tokens, toolsIndex - 2);
  if (openIndex === -1) return undefined;
  const scan: DestructuringScan = {
    tokens,
    source,
    openIndex,
    names: [],
    innerDepth: 0,
    expectingKey: true,
  };
  for (let index = openIndex + 1; index < toolsIndex - 2; index += 1) {
    const token = tokens[index];
    if (token && scanDestructuringToken(scan, index, token) === "all") return "all";
  }
  return scan.names;
}

function scanDestructuringToken(
  scan: DestructuringScan,
  index: number,
  token: MaskedToken,
): "all" | undefined {
  const value = token.value;
  if (NESTING_OPENERS.has(value)) {
    if (scan.innerDepth === 0 && scan.expectingKey && value === "[") return "all";
    scan.innerDepth += 1;
    return undefined;
  }
  if (NESTING_CLOSERS.has(value)) {
    scan.innerDepth = Math.max(0, scan.innerDepth - 1);
    return undefined;
  }
  if (scan.innerDepth > 0) return undefined;
  if (value === ",") {
    scan.expectingKey = true;
    return undefined;
  }
  if (!scan.expectingKey) return undefined;
  return readDestructuredKey(scan, index, token);
}

function readDestructuredKey(
  scan: DestructuringScan,
  index: number,
  token: MaskedToken,
): "all" | undefined {
  const value = token.value;
  if (value === "...") return "all";
  if (IDENTIFIER_PATTERN.test(value)) {
    scan.names.push(value);
    scan.expectingKey = false;
    return undefined;
  }
  if (value !== ":") return undefined;
  const prevEnd = scan.tokens[index - 1]?.end ?? scan.tokens[scan.openIndex]!.end;
  const literal = decodeStaticStringLiteral(scan.source.slice(prevEnd, token.start));
  if (literal === undefined) return "all";
  scan.names.push(literal);
  scan.expectingKey = false;
  return undefined;
}

interface BracketAccess {
  readonly closeIndex: number;
  readonly literal: string | undefined;
}

function readBracketAccess(
  tokens: readonly MaskedToken[],
  openIndex: number,
  code: string,
): BracketAccess | undefined {
  const closeIndex = findMatchingBracket(tokens, openIndex);
  if (closeIndex === -1) return undefined;
  const literal = decodeStaticStringLiteral(
    code.slice(tokens[openIndex]!.end, tokens[closeIndex]!.start),
  );
  return { closeIndex, literal };
}

function addBracketLiteral(
  tokens: readonly MaskedToken[],
  openIndex: number,
  code: string,
  add: (name: string) => void,
): "ok" | "all" {
  const literal = readBracketAccess(tokens, openIndex, code)?.literal;
  if (literal === undefined) return "all";
  add(literal);
  return "ok";
}

function analyzeMemberAccess(
  tokens: readonly MaskedToken[],
  toolsEndIndex: number,
  operator: string,
  code: string,
  add: (name: string) => void,
): "ok" | "all" {
  const member = tokens[toolsEndIndex + 2];
  if (member && IDENTIFIER_PATTERN.test(member.value)) {
    add(member.value);
    return "ok";
  }
  if (operator === "?." && member?.value === "[") {
    return addBracketLiteral(tokens, toolsEndIndex + 2, code, add);
  }
  return "all";
}

function addDestructuredNames(
  destructured: string[] | "all" | undefined,
  add: (name: string) => void,
): "ok" | "all" {
  if (destructured === undefined || destructured === "all") return "all";
  for (const name of destructured) add(name);
  return "ok";
}

function analyzeToolsAccess(
  tokens: readonly MaskedToken[],
  toolsStartIndex: number,
  toolsEndIndex: number,
  code: string,
  add: (name: string) => void,
): "ok" | "all" {
  const next = tokens[toolsEndIndex + 1];
  if (next?.value === "." || next?.value === "?.") {
    return analyzeMemberAccess(tokens, toolsEndIndex, next.value, code, add);
  }
  if (next?.value === "[") return addBracketLiteral(tokens, toolsEndIndex + 1, code, add);
  return addDestructuredNames(extractDestructuredToolNames(tokens, toolsStartIndex, code), add);
}

/** Statically analyze code-mode JS source to determine which tools it may reach. */
export function reachesToolsFromSource(code: string): "all" | string[] {
  const masked = maskJavaScriptCommentsAndStrings(code);
  const tokens = tokenizeMasked(masked);
  const reached: string[] = [];
  const seen = new Set<string>();
  const add = (name: string) => {
    if (seen.has(name)) return;
    seen.add(name);
    reached.push(name);
  };
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token || isPropertyPosition(tokens, index) || isBindingDeclaration(tokens, index)) {
      continue;
    }
    const resumeIndex = scanReachingToken(tokens, index, token.value, code, add);
    if (resumeIndex === "all") return "all";
    index = resumeIndex;
  }
  return reached;
}

function scanReachingToken(
  tokens: readonly MaskedToken[],
  index: number,
  value: string,
  code: string,
  add: (name: string) => void,
): number | "all" {
  if (CALLED_DISCOVERY_GLOBALS.has(value)) return tokens[index + 1]?.value === "(" ? "all" : index;
  if (DISCOVERY_GLOBALS.has(value)) return "all";
  if (value === "globalThis") return scanGlobalThisAccess(tokens, index, code, add);
  if (value !== "tools") return index;
  const previous = tokens[index - 1]?.value;
  const toolsStartIndex =
    (previous === "." || previous === "?.") && isGlobalThisReference(tokens, index - 2)
      ? index - 2
      : index;
  return analyzeToolsAccess(tokens, toolsStartIndex, index, code, add) === "all" ? "all" : index;
}

function globalThisBracketIndex(tokens: readonly MaskedToken[], index: number): number {
  const next = tokens[index + 1]?.value;
  if (next === "[") return index + 1;
  if (next === "?." && tokens[index + 2]?.value === "[") return index + 2;
  return -1;
}

function scanGlobalThisAccess(
  tokens: readonly MaskedToken[],
  index: number,
  code: string,
  add: (name: string) => void,
): number | "all" {
  const openIndex = globalThisBracketIndex(tokens, index);
  if (openIndex === -1) return index;
  const access = readBracketAccess(tokens, openIndex, code);
  if (!access) return "all";
  const { closeIndex, literal } = access;
  if (literal === undefined) return index;
  if (DISCOVERY_GLOBALS.has(literal)) return "all";
  if (literal !== "tools") return index;
  return analyzeToolsAccess(tokens, index, closeIndex, code, add) === "all" ? "all" : closeIndex;
}

/** Options controlling which direct declarations may be hidden in `"only"` mode. */
export interface ComputeHiddenDeclarationsOptions {
  readonly excludeEditWrite?: boolean;
  readonly hasUI?: boolean;
}

/** Compute tool names whose direct declarations should be hidden when code mode runs in `"only"` mode. */
export function computeHiddenDeclarations(
  loadout: ToolLoadout,
  mode: "on" | "only",
  options?: ComputeHiddenDeclarationsOptions,
): string[] {
  if (mode !== "only") return [];
  const excludeEditWrite = options?.excludeEditWrite ?? true;
  const hasUI = options?.hasUI ?? true;
  const callableNames = new Set(loadout.callable.map((tool) => tool.name));
  return loadout.declared
    .filter((tool) => {
      if (!callableNames.has(tool.name)) return false;
      if (BRIDGE_EXCLUDED_TOOLS.has(tool.name) || ALWAYS_DECLARED_TOOLS.has(tool.name)) {
        return false;
      }
      if (excludeEditWrite && EDIT_WRITE_TOOLS.has(tool.name)) return false;
      if (!hasUI && UI_TOOL_NAMES.has(tool.name)) return false;
      const exposure =
        loadout.getExposure instanceof Function ? loadout.getExposure(tool.name) : undefined;
      if (exposure === "hidden" || exposure === "model-only") return false;
      return true;
    })
    .map((tool) => tool.name);
}
