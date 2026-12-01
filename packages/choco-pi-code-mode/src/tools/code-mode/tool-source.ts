import {
  BRIDGE_EXCLUDED_TOOLS,
  registeredToolNames,
  registeredToolRunner,
  type ToolCatalogEntry,
} from "./registered-tool-bridge.ts";
import { CATALOG_TOOL_NAME } from "./codemode-catalog.ts";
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
  const directOnly =
    directOnlyNames !== undefined
      ? [...directOnlyNames]
      : visibleAllTools
        ? visibleAllTools
            .filter(
              (tool) =>
                !cellNames.includes(tool.name) &&
                (tool.exposure === "model-only" || BRIDGE_EXCLUDED_TOOLS.has(tool.name)),
            )
            .map((tool) => tool.name)
            .sort((left, right) => left.localeCompare(right))
        : effectiveRegisteredNames.filter(
            (name) => BRIDGE_EXCLUDED_TOOLS.has(name) && !cellNames.includes(name),
          );
  const namespaceGuard = unavailableToolsGuardPreamble(
    cellNames,
    effectiveRegisteredNames,
    directOnly,
  );
  return `globalThis.ALL_TOOLS=globalThis.ALL_TOOLS.filter(({name})=>${JSON.stringify(deferredNames)}.includes(name));Object.defineProperty(globalThis.ALL_TOOLS,"direct_only",{value:Object.freeze(${JSON.stringify(directOnly)})});${namespaceGuard}${source}`;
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
    if (match.index !== undefined && executableCode.slice(match.index, match.index + 5) === "tools")
      return true;
  }
  return false;
}

export function maskJavaScriptCommentsAndStrings(code: string): string {
  const output = code.split("");
  let state: "code" | "line-comment" | "block-comment" | "string" | "regex" | "template" = "code";
  let quote = "";
  let regexClass = false;
  let templateExpressionDepth: number | undefined;
  const templateReturnDepths: Array<number | undefined> = [];
  for (let index = 0; index < code.length; index += 1) {
    const current = code[index]!;
    const next = code[index + 1];
    if (state === "template") {
      output[index] = current === "\n" || current === "\r" ? current : " ";
      if (current === "\\") {
        if (next !== undefined) output[index + 1] = " ";
        index += 1;
      } else if (current === "$" && next === "{") {
        output[index + 1] = " ";
        templateExpressionDepth = 1;
        state = "code";
        index += 1;
      } else if (current === "`") {
        templateExpressionDepth = templateReturnDepths.pop();
        state = "code";
      }
      continue;
    }
    if (state === "code") {
      if (templateExpressionDepth !== undefined && current === "{") {
        templateExpressionDepth += 1;
      } else if (templateExpressionDepth !== undefined && current === "}") {
        templateExpressionDepth -= 1;
        if (templateExpressionDepth === 0) {
          output[index] = " ";
          templateExpressionDepth = undefined;
          state = "template";
        }
      } else if (current === "/" && next === "/") {
        output[index] = output[index + 1] = " ";
        state = "line-comment";
        index += 1;
      } else if (current === "/" && next === "*") {
        output[index] = output[index + 1] = " ";
        state = "block-comment";
        index += 1;
      } else if (current === "/" && isRegexLiteralStart(code, index)) {
        output[index] = " ";
        regexClass = false;
        state = "regex";
      } else if (current === '"' || current === "'") {
        output[index] = " ";
        quote = current;
        state = "string";
      } else if (current === "`") {
        output[index] = " ";
        templateReturnDepths.push(templateExpressionDepth);
        templateExpressionDepth = undefined;
        state = "template";
      }
      continue;
    }
    if (state === "line-comment") {
      if (current === "\n" || current === "\r") state = "code";
      else output[index] = " ";
      continue;
    }
    if (state === "regex") {
      output[index] = current === "\n" || current === "\r" ? current : " ";
      if (current === "\\") {
        if (next !== undefined) output[index + 1] = " ";
        index += 1;
      } else if (current === "[") regexClass = true;
      else if (current === "]") regexClass = false;
      else if (current === "/" && !regexClass) state = "code";
      continue;
    }
    output[index] = current === "\n" || current === "\r" ? current : " ";
    if (state === "block-comment") {
      if (current === "*" && next === "/") {
        output[index + 1] = " ";
        state = "code";
        index += 1;
      }
      continue;
    }
    if (current === "\\") {
      if (next !== undefined) output[index + 1] = " ";
      index += 1;
    } else if (current === quote) {
      state = "code";
      quote = "";
    }
  }
  return output.join("");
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
