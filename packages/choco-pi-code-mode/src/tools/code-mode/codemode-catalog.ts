import type { ToolLoadout } from "@earendil-works/pi-coding-agent";
import { compile, lit, num, obj, opt, str, union } from "@earendil-works/pi-schema";
import {
  createToolSearchIndex,
  describeIndexedNamespace,
  describeIndexedTool,
  searchToolIndex,
  type ToolSearchEntry,
  type ToolSearchOptions,
} from "@choco-pi/shared/tool-search-index";
import { conditionalProperties, isBoundaryValue } from "../../adapter/runtime-values.ts";
import { isString } from "../../value-guards.ts";
import { isFunctionValue } from "../boundary.ts";
import { BRIDGE_EXCLUDED_TOOLS, UI_TOOL_NAMES } from "./registered-tool-bridge.ts";
import { maskJavaScriptCommentsAndStrings } from "./tool-source.ts";
import type {
  CodeModeToolDefinition,
  CustomToolDefinition,
  ProgrammaticCodeModeToolDefinition,
} from "./types.ts";

/** Internal hidden delegate tool name backing `searchTools`, `describeTool`, and `describeNamespace`. */
export const CATALOG_TOOL_NAME = "__pi_catalog";

const DISCOVERY_GLOBALS: ReadonlySet<string> = new Set([
  "searchTools",
  "describeTool",
  "describeNamespace",
  "ALL_TOOLS",
]);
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

function toSearchEntries(tools: readonly CodeModeToolDefinition[]): ToolSearchEntry[] {
  const entries: ToolSearchEntry[] = [];
  for (const tool of tools) {
    if (tool.name === CATALOG_TOOL_NAME) continue;
    if (!isCustomTool(tool) && tool.exposure === "hidden") continue;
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

/** Single-line preamble exposing `searchTools`, `describeTool`, and `describeNamespace` via `tools["__pi_catalog"]`. */
export function catalogGlobalPreamble(): string {
  const key = JSON.stringify(CATALOG_TOOL_NAME);
  return `globalThis.searchTools=(query,options)=>globalThis.tools[${key}]({action:"search",query,limit:options?.limit,namespace:options?.namespace});globalThis.describeTool=(name)=>globalThis.tools[${key}]({action:"describe_tool",name});globalThis.describeNamespace=(name)=>globalThis.tools[${key}]({action:"describe_namespace",name});`;
}

/** Build the hidden `__pi_catalog` delegate tool serving BM25 search and tool/namespace descriptions. */
export function catalogBridgeToolDefinition(
  getTools: () => readonly CodeModeToolDefinition[],
): ProgrammaticCodeModeToolDefinition {
  return {
    name: CATALOG_TOOL_NAME,
    label: CATALOG_TOOL_NAME,
    usage: `await tools[${JSON.stringify(CATALOG_TOOL_NAME)}](request)`,
    description:
      "Internal catalog discovery delegate for searchTools, describeTool, and describeNamespace.",
    deferLoading: true,
    exposure: "hidden",
    kind: "function",
    inputSchema: { type: "object", additionalProperties: true },
    async invoke(input) {
      if (!catalogRequestValidator.check(input)) {
        const firstError = catalogRequestValidator.errors(input)[0]?.message ?? "schema mismatch";
        throw new Error(`Invalid ${CATALOG_TOOL_NAME} request: ${firstError}`);
      }
      const request = input;
      const index = createToolSearchIndex(toSearchEntries(getTools()));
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
    },
  };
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

function extractDestructuredToolNames(
  tokens: readonly MaskedToken[],
  toolsIndex: number,
  source: string,
): string[] | "all" | undefined {
  if (tokens[toolsIndex - 1]?.value !== "=") return undefined;
  if (tokens[toolsIndex - 2]?.value !== "}") return undefined;
  let depth = 0;
  let openIndex = -1;
  for (let index = toolsIndex - 2; index >= 0; index -= 1) {
    const value = tokens[index]?.value;
    if (value === "}") depth += 1;
    else if (value === "{") {
      depth -= 1;
      if (depth === 0) {
        openIndex = index;
        break;
      }
    }
  }
  if (openIndex === -1) return undefined;
  const names: string[] = [];
  let innerDepth = 0;
  let expectingKey = true;
  for (let index = openIndex + 1; index < toolsIndex - 2; index += 1) {
    const token = tokens[index];
    if (!token) continue;
    const value = token.value;
    if (value === "{" || value === "[" || value === "(") {
      if (innerDepth === 0 && expectingKey && value === "[") return "all";
      innerDepth += 1;
      continue;
    }
    if (value === "}" || value === "]" || value === ")") {
      innerDepth = Math.max(0, innerDepth - 1);
      continue;
    }
    if (innerDepth > 0) continue;
    if (value === ",") {
      expectingKey = true;
      continue;
    }
    if (!expectingKey) continue;
    if (value === "...") return "all";
    if (IDENTIFIER_PATTERN.test(value)) {
      names.push(value);
      expectingKey = false;
      continue;
    }
    if (value === ":") {
      const prevEnd = tokens[index - 1]?.end ?? tokens[openIndex]!.end;
      const literal = decodeStaticStringLiteral(source.slice(prevEnd, token.start));
      if (literal === undefined) return "all";
      names.push(literal);
      expectingKey = false;
    }
  }
  return names;
}

function analyzeToolsAccess(
  tokens: readonly MaskedToken[],
  toolsStartIndex: number,
  toolsEndIndex: number,
  code: string,
  add: (name: string) => void,
): "ok" | "all" {
  const next = tokens[toolsEndIndex + 1];
  if (next && (next.value === "." || next.value === "?.")) {
    const member = tokens[toolsEndIndex + 2];
    if (member && IDENTIFIER_PATTERN.test(member.value)) {
      add(member.value);
      return "ok";
    }
    if (next.value === "?." && member?.value === "[") {
      const closeIndex = findMatchingBracket(tokens, toolsEndIndex + 2);
      if (closeIndex === -1) return "all";
      const literal = decodeStaticStringLiteral(code.slice(member.end, tokens[closeIndex]!.start));
      if (literal === undefined) return "all";
      add(literal);
      return "ok";
    }
    return "all";
  }
  if (next?.value === "[") {
    const closeIndex = findMatchingBracket(tokens, toolsEndIndex + 1);
    if (closeIndex === -1) return "all";
    const literal = decodeStaticStringLiteral(code.slice(next.end, tokens[closeIndex]!.start));
    if (literal === undefined) return "all";
    add(literal);
    return "ok";
  }
  const destructured = extractDestructuredToolNames(tokens, toolsStartIndex, code);
  if (destructured === "all") return "all";
  if (destructured !== undefined) {
    for (const name of destructured) add(name);
    return "ok";
  }
  return "all";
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
    if (DISCOVERY_GLOBALS.has(token.value)) return "all";
    if (token.value === "globalThis") {
      const next = tokens[index + 1];
      const openIndex =
        next?.value === "["
          ? index + 1
          : next?.value === "?." && tokens[index + 2]?.value === "["
            ? index + 2
            : -1;
      if (openIndex !== -1) {
        const closeIndex = findMatchingBracket(tokens, openIndex);
        if (closeIndex === -1) return "all";
        const literal = decodeStaticStringLiteral(
          code.slice(tokens[openIndex]!.end, tokens[closeIndex]!.start),
        );
        if (literal !== undefined) {
          if (DISCOVERY_GLOBALS.has(literal)) return "all";
          if (literal === "tools") {
            if (analyzeToolsAccess(tokens, index, closeIndex, code, add) === "all") return "all";
            index = closeIndex;
          }
        }
      }
      continue;
    }
    if (token.value !== "tools") continue;
    const previous = tokens[index - 1]?.value;
    const toolsStartIndex =
      (previous === "." || previous === "?.") && isGlobalThisReference(tokens, index - 2)
        ? index - 2
        : index;
    if (analyzeToolsAccess(tokens, toolsStartIndex, index, code, add) === "all") return "all";
  }
  return reached;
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
      const exposure = isFunctionValue(loadout.getExposure)
        ? loadout.getExposure(tool.name)
        : undefined;
      if (exposure === "hidden" || exposure === "model-only") return false;
      return true;
    })
    .map((tool) => tool.name);
}
