import {
  BRIDGE_EXCLUDED_TOOLS,
  registeredToolNames,
  registeredToolRunner,
  type ToolCatalogEntry,
} from "./registered-tool-bridge.ts";
import { CATALOG_TOOL_NAME } from "./catalog-tool-name.ts";
import { unavailableToolsGuardPreamble } from "./tools-namespace.ts";
import type { CodeModeToolDefinition } from "./types.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export function scopeAllToolsToDeferredCustom(
  source: string,
  tools: CodeModeToolDefinition[],
  ctx?: ExtensionContext,
  registeredNames?: readonly string[],
  allTools?: readonly ToolCatalogEntry[],
  directOnlyNames?: readonly string[],
): string {
  const deferredNames = tools
    .filter(
      (tool) =>
        tool.deferLoading &&
        tool.name !== CATALOG_TOOL_NAME &&
        ("command" in tool || tool.exposure !== "hidden"),
    )
    .map((tool) => tool.name);
  const cellNames = tools.map((tool) => tool.name);
  const visibleAllTools = allTools?.filter((tool) => tool.exposure !== "hidden");
  const effectiveRegisteredNames =
    registeredNames ??
    (visibleAllTools
      ? visibleAllTools.map((tool) => tool.name).sort((left, right) => left.localeCompare(right))
      : registeredToolNames(registeredToolRunner(ctx)));
  const directOnly = resolveDirectOnlyNames(
    directOnlyNames,
    visibleAllTools,
    cellNames,
    effectiveRegisteredNames,
  );
  const namespaceGuard = unavailableToolsGuardPreamble(
    cellNames,
    effectiveRegisteredNames,
    directOnly,
  );
  return `globalThis.ALL_TOOLS=globalThis.ALL_TOOLS.filter(({name})=>${JSON.stringify(deferredNames)}.includes(name));Object.defineProperty(globalThis.ALL_TOOLS,"direct_only",{value:Object.freeze(${JSON.stringify(directOnly)})});${namespaceGuard}${source}`;
}

function resolveDirectOnlyNames(
  directOnlyNames: readonly string[] | undefined,
  visibleAllTools: readonly ToolCatalogEntry[] | undefined,
  cellNames: readonly string[],
  registeredNames: readonly string[],
): string[] {
  if (directOnlyNames !== undefined) return [...directOnlyNames];
  if (!visibleAllTools) {
    return registeredNames.filter(
      (name) => BRIDGE_EXCLUDED_TOOLS.has(name) && !cellNames.includes(name),
    );
  }
  return visibleAllTools
    .filter(
      (tool) =>
        !cellNames.includes(tool.name) &&
        (tool.exposure === "model-only" || BRIDGE_EXCLUDED_TOOLS.has(tool.name)),
    )
    .map((tool) => tool.name)
    .sort((left, right) => left.localeCompare(right));
}

export function directToolYieldTime(code: string, tools: CodeModeToolDefinition[]): number | null {
  const executableCode = maskJavaScriptCommentsAndStrings(code);
  let forced: number | undefined;
  for (const tool of tools) {
    if (tool.yieldTimeMs === undefined) continue;
    const name = escapeRegExp(tool.name);
    const directReference = new RegExp(`\\btools\\s*\\.\\s*${name}(?![a-zA-Z0-9_$])\\s*\\(`);
    const bracketReference = new RegExp(`\\btools\\s*\\[\\s*(["'])${name}\\1\\s*\\]\\s*\\(`, "g");
    if (
      !directReference.test(executableCode) &&
      !hasExecutableBracketReference(code, executableCode, bracketReference)
    )
      continue;
    forced = forced === undefined ? tool.yieldTimeMs : Math.max(forced, tool.yieldTimeMs);
  }
  return forced ?? null;
}

function hasExecutableBracketReference(
  code: string,
  executableCode: string,
  pattern: RegExp,
): boolean {
  for (const match of code.matchAll(pattern)) {
    if (executableCode.slice(match.index, match.index + 5) === "tools") return true;
  }
  return false;
}

type MaskState = "code" | "line-comment" | "block-comment" | "string" | "regex" | "template";

interface MaskScanner {
  readonly code: string;
  readonly output: string[];
  state: MaskState;
  quote: string;
  regexClass: boolean;
  templateExpressionDepth: number | undefined;
  readonly templateReturnDepths: Array<number | undefined>;
}

type MaskStep = (
  scanner: MaskScanner,
  index: number,
  current: string,
  next: string | undefined,
) => number;

const MASK_STEPS = {
  code: scanCodeChar,
  "line-comment": maskLineCommentChar,
  "block-comment": maskBlockCommentChar,
  string: maskStringChar,
  regex: maskRegexChar,
  template: maskTemplateChar,
} satisfies Record<MaskState, MaskStep>;

export function maskJavaScriptCommentsAndStrings(code: string): string {
  const scanner: MaskScanner = {
    code,
    output: code.split(""),
    state: "code",
    quote: "",
    regexClass: false,
    templateExpressionDepth: undefined,
    templateReturnDepths: [],
  };
  for (let index = 0; index < code.length; index += 1) {
    index += MASK_STEPS[scanner.state](scanner, index, code[index]!, code[index + 1]);
  }
  return scanner.output.join("");
}

function blankPreservingLineBreak(scanner: MaskScanner, index: number, current: string): void {
  scanner.output[index] = current === "\n" || current === "\r" ? current : " ";
}

function skipEscapedChar(scanner: MaskScanner, index: number, next: string | undefined): number {
  if (next !== undefined) scanner.output[index + 1] = " ";
  return 1;
}

function openComment(scanner: MaskScanner, index: number, state: MaskState): number {
  scanner.output[index] = scanner.output[index + 1] = " ";
  scanner.state = state;
  return 1;
}

function trackTemplateExpressionBrace(
  scanner: MaskScanner,
  index: number,
  current: string,
  depth: number,
): void {
  if (current === "{") {
    scanner.templateExpressionDepth = depth + 1;
    return;
  }
  const remaining = depth - 1;
  if (remaining !== 0) {
    scanner.templateExpressionDepth = remaining;
    return;
  }
  scanner.output[index] = " ";
  scanner.templateExpressionDepth = undefined;
  scanner.state = "template";
}

function scanCodeChar(
  scanner: MaskScanner,
  index: number,
  current: string,
  next: string | undefined,
): number {
  const depth = scanner.templateExpressionDepth;
  if (depth !== undefined && (current === "{" || current === "}")) {
    trackTemplateExpressionBrace(scanner, index, current, depth);
    return 0;
  }
  if (current === "/" && next === "/") return openComment(scanner, index, "line-comment");
  if (current === "/" && next === "*") return openComment(scanner, index, "block-comment");
  if (current === "/" && isRegexLiteralStart(scanner.code, index)) {
    scanner.output[index] = " ";
    scanner.regexClass = false;
    scanner.state = "regex";
  } else if (current === '"' || current === "'") {
    scanner.output[index] = " ";
    scanner.quote = current;
    scanner.state = "string";
  } else if (current === "`") {
    scanner.output[index] = " ";
    scanner.templateReturnDepths.push(depth);
    scanner.templateExpressionDepth = undefined;
    scanner.state = "template";
  }
  return 0;
}

function maskLineCommentChar(scanner: MaskScanner, index: number, current: string): number {
  if (current === "\n" || current === "\r") scanner.state = "code";
  else scanner.output[index] = " ";
  return 0;
}

function maskBlockCommentChar(
  scanner: MaskScanner,
  index: number,
  current: string,
  next: string | undefined,
): number {
  blankPreservingLineBreak(scanner, index, current);
  if (current !== "*" || next !== "/") return 0;
  scanner.output[index + 1] = " ";
  scanner.state = "code";
  return 1;
}

function maskStringChar(
  scanner: MaskScanner,
  index: number,
  current: string,
  next: string | undefined,
): number {
  blankPreservingLineBreak(scanner, index, current);
  if (current === "\\") return skipEscapedChar(scanner, index, next);
  if (current === scanner.quote) {
    scanner.state = "code";
    scanner.quote = "";
  }
  return 0;
}

function maskRegexChar(
  scanner: MaskScanner,
  index: number,
  current: string,
  next: string | undefined,
): number {
  blankPreservingLineBreak(scanner, index, current);
  if (current === "\\") return skipEscapedChar(scanner, index, next);
  if (current === "[") scanner.regexClass = true;
  else if (current === "]") scanner.regexClass = false;
  else if (current === "/" && !scanner.regexClass) scanner.state = "code";
  return 0;
}

function maskTemplateChar(
  scanner: MaskScanner,
  index: number,
  current: string,
  next: string | undefined,
): number {
  blankPreservingLineBreak(scanner, index, current);
  if (current === "\\") return skipEscapedChar(scanner, index, next);
  if (current === "$" && next === "{") {
    scanner.output[index + 1] = " ";
    scanner.templateExpressionDepth = 1;
    scanner.state = "code";
    return 1;
  }
  if (current === "`") {
    scanner.templateExpressionDepth = scanner.templateReturnDepths.pop();
    scanner.state = "code";
  }
  return 0;
}

function isRegexLiteralStart(code: string, index: number): boolean {
  const previous = code.slice(0, index).trimEnd();
  if (!previous) return true;
  if ("([{:;,=!?&|+-*%^~<>".includes(previous.at(-1)!)) return true;
  return /(?:^|[^\w$])(return|throw|case|delete|void|typeof|instanceof|in|of|yield|await|else|do)$/.test(
    previous,
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
