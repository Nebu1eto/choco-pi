import type { AgentToolResult, Theme, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { getKeybindings, Text, truncateToWidth } from "@earendil-works/pi-tui";

import { compileAgentBrowserElectron } from "./input-modes/electron.ts";
import { compileAgentBrowserJob, compileAgentBrowserQaPreset } from "./input-modes/job.ts";
import {
  compileAgentBrowserNetworkSourceLookup,
  compileAgentBrowserSourceLookup,
} from "./input-modes/lookups.ts";
import { compileAgentBrowserSemanticAction } from "./input-modes/semantic-action.ts";
import { hasRuntimeType, isRecord } from "./parsing.ts";
import type { RuntimeValue as HostValue } from "@choco-pi/shared/runtime-values";
import { parseAgentBrowserDiagnostic } from "./results/presentation/errors.ts";
import { redactInvocationArgs } from "./runtime.ts";

const TUI_INVOCATION_PREVIEW_MAX_CHARS = 160;
const TUI_COLLAPSED_OUTPUT_MAX_LINES = 12;
const ANSI_CONTROL_SEQUENCE_PATTERN = new RegExp(
  String.raw`\x1B(?:\][^\x07\x1B\r\n\u2028\u2029]*(?:\x07|\x1B\\)|\[[0-?]*[ -/]*[@-~]|P[^\x1B\r\n\u2028\u2029]*(?:\x1B\\)|_[^\x1B\r\n\u2028\u2029]*(?:\x1B\\)|\^[^\x1B\r\n\u2028\u2029]*(?:\x1B\\)|[@-Z\\-_])`,
  "g",
);
const JSON_TOKEN_PATTERN =
  /"(?:\\.|[^"\\])*"(?=\s*:)|"(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[{}[\],:]/g;
const UNSAFE_DISPLAY_CONTROL_PATTERN = new RegExp(
  String.raw`[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\x80-\x9F]`,
  "g",
);
const UNSAFE_DISPLAY_DIRECTIONAL_PATTERN = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const UNSAFE_DISPLAY_ZERO_WIDTH_PATTERN = /[\u200B-\u200D\u2060\uFEFF]/g;

function sanitizeDisplayText(value: string, markRemovedSequences = false): string {
  let sanitized = value
    .replace(/\r\n?/g, "\n")
    .replace(ANSI_CONTROL_SEQUENCE_PATTERN, markRemovedSequences ? "�" : "")
    .replace(UNSAFE_DISPLAY_CONTROL_PATTERN, "�")
    .replace(UNSAFE_DISPLAY_DIRECTIONAL_PATTERN, "�");
  if (markRemovedSequences)
    sanitized = sanitized
      .replace(/[\u2028\u2029]/g, "\n")
      .replace(UNSAFE_DISPLAY_ZERO_WIDTH_PATTERN, "�");
  return sanitized;
}

function replaceTabsForDisplay(value: string): string {
  return value.replaceAll("\t", "    ");
}

function trimTrailingBlankLines(lines: string[]): string[] {
  let end = lines.length;
  while (end > 0 && lines[end - 1].trim().length === 0) {
    end -= 1;
  }
  return lines.slice(0, end);
}

function isJsonDocumentText(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

type JsonTokenColor = "syntaxPunctuation" | "syntaxString" | "syntaxType" | "syntaxVariable";

function isJsonObjectKey(line: string, token: string, index: number): boolean {
  return (
    /"\s*$/.test(token) &&
    line
      .slice(index + token.length)
      .trimStart()
      .startsWith(":")
  );
}

function getJsonTokenColor(line: string, token: string, index: number): JsonTokenColor {
  if (token.startsWith('"'))
    return isJsonObjectKey(line, token, index) ? "syntaxVariable" : "syntaxString";
  return /^[{}[\],:]$/.test(token) ? "syntaxPunctuation" : "syntaxType";
}

function colorizeJsonLine(line: string, theme: Theme): string {
  let output = "";
  let cursor = 0;
  for (const match of line.matchAll(JSON_TOKEN_PATTERN)) {
    const token = match[0];
    const index = match.index ?? 0;
    output += line.slice(cursor, index);
    output += theme.fg(getJsonTokenColor(line, token, index), token);
    cursor = index + token.length;
  }
  return output + line.slice(cursor);
}

function getPrimaryTextContent(result: AgentToolResult<unknown>): string {
  const textContent = result.content.find((item) => item.type === "text");
  return textContent?.type === "text" ? textContent.text : "";
}

function colorizeToolOutputLines(outputText: string, theme: Theme, isError: boolean): string[] {
  const normalizedLines = trimTrailingBlankLines(
    replaceTabsForDisplay(sanitizeDisplayText(outputText)).split("\n"),
  );
  const normalizedText = normalizedLines.join("\n");
  if (normalizedText.length === 0) return [];
  const isJsonDocument = !isError && isJsonDocumentText(normalizedText);
  return normalizedLines.map((line) => {
    if (line.length === 0) {
      return "";
    }
    if (isJsonDocument) return colorizeJsonLine(line, theme);
    return isError ? theme.fg("error", line) : theme.fg("toolOutput", line);
  });
}

function formatExpandHint(theme: Theme): string {
  const key = getKeybindings().getKeys("app.tools.expand")[0] ?? "ctrl+o";
  return `${theme.fg("dim", key)} ${theme.fg("muted", "to expand")}`;
}

function formatVisualTruncationNotice(
  remainingLines: number,
  totalLines: number,
  theme: Theme,
  width: number,
): string {
  const notice = `${theme.fg("muted", `... (${remainingLines} more lines, ${totalLines} total, `)}${formatExpandHint(theme)}${theme.fg("muted", ")")}`;
  return truncateToWidth(notice, Math.max(0, width));
}

interface StructuredModeInput {
  args?: unknown;
  electron?: unknown;
  job?: unknown;
  network_source_lookup?: unknown;
  qa?: unknown;
  script?: unknown;
  semantic_action?: unknown;
  session_mode?: unknown;
  source_lookup?: unknown;
  stdin?: unknown;
}

interface StructuredModeInvocation {
  mode?: string;
  rawArgs: string[];
  scriptSource?: string;
}

interface CompiledModePreview {
  compileArgs: (input: StructuredModeInput) => string[];
  mode: "electron" | "job" | "network_source_lookup" | "qa" | "semantic_action" | "source_lookup";
}

function compileElectronPreviewArgs(input: StructuredModeInput): string[] {
  const electron = compileAgentBrowserElectron(input.electron);
  return electron.compiled ? ["electron", electron.compiled.action] : [];
}

const COMPILED_MODE_PREVIEWS: readonly CompiledModePreview[] = [
  {
    mode: "semantic_action",
    compileArgs: (input) =>
      compileAgentBrowserSemanticAction(input.semantic_action).compiled?.args ?? [],
  },
  { mode: "job", compileArgs: (input) => compileAgentBrowserJob(input.job).compiled?.args ?? [] },
  {
    mode: "qa",
    compileArgs: (input) => compileAgentBrowserQaPreset(input.qa).compiled?.args ?? [],
  },
  {
    mode: "source_lookup",
    compileArgs: (input) =>
      compileAgentBrowserSourceLookup(input.source_lookup).compiled?.args ?? [],
  },
  {
    mode: "network_source_lookup",
    compileArgs: (input) =>
      compileAgentBrowserNetworkSourceLookup(input.network_source_lookup).compiled?.args ?? [],
  },
  { mode: "electron", compileArgs: compileElectronPreviewArgs },
];

function getStructuredModeInvocation(input: StructuredModeInput): StructuredModeInvocation {
  if (hasRuntimeType(input.script, "string"))
    return { mode: "script", rawArgs: [], scriptSource: input.script };
  if (Array.isArray(input.args))
    return {
      rawArgs: input.args.filter((value): value is string => hasRuntimeType(value, "string")),
    };
  const preview = COMPILED_MODE_PREVIEWS.find(({ mode }) => input[mode] !== undefined);
  return preview ? { mode: preview.mode, rawArgs: preview.compileArgs(input) } : { rawArgs: [] };
}

function formatInvocationPreview(rawArgs: string[]): string {
  const redactedArgs = redactInvocationArgs(rawArgs);
  const invocation = sanitizeDisplayText(redactedArgs.join(" ")).replace(/\s+/g, " ").trim();
  return invocation.length > TUI_INVOCATION_PREVIEW_MAX_CHARS
    ? `${invocation.slice(0, TUI_INVOCATION_PREVIEW_MAX_CHARS - 3)}...`
    : invocation;
}

function formatScriptSourceForDisplay(source: string, expanded: boolean): string {
  const sanitizedSource = replaceTabsForDisplay(sanitizeDisplayText(source, true));
  if (expanded) return sanitizedSource;
  const preview = sanitizedSource.replace(/\n/g, " ↵ ").replace(/\s+/g, " ").trim();
  return preview.length > TUI_INVOCATION_PREVIEW_MAX_CHARS
    ? `${preview.slice(0, TUI_INVOCATION_PREVIEW_MAX_CHARS - 3)}...`
    : preview;
}

export function formatAgentBrowserRenderCall(
  args: HostValue,
  theme: Theme,
  expanded = false,
): string {
  const input: StructuredModeInput = isRecord(args) ? args : {};
  const { mode, rawArgs, scriptSource } = getStructuredModeInvocation(input);
  const invocationPreview =
    scriptSource === undefined
      ? formatInvocationPreview(rawArgs)
      : formatScriptSourceForDisplay(scriptSource, expanded);
  let text = theme.fg("toolTitle", theme.bold("agent_browser"));
  if (mode) {
    text += ` ${theme.fg("accent", mode)}`;
    if (scriptSource !== undefined && expanded) {
      text += `\n${theme.fg("dim", "Source:")}\n${theme.fg("accent", invocationPreview)}`;
    } else if (invocationPreview.length > 0) {
      text += ` ${theme.fg("dim", "→")} ${theme.fg("accent", invocationPreview)}`;
    }
  } else if (invocationPreview.length > 0) {
    text += ` ${theme.fg("accent", invocationPreview)}`;
  }
  if (input.session_mode === "fresh") {
    text += theme.fg("dim", " session_mode=fresh");
  }
  if (hasRuntimeType(input.stdin, "string")) {
    text += theme.fg("dim", " + stdin");
  }
  return text;
}

export function formatAgentBrowserRenderResult(
  result: AgentToolResult<unknown>,
  options: { expanded: boolean; isPartial: boolean },
  theme: Theme,
  isError: boolean,
): string {
  if (options.isPartial) {
    return theme.fg("warning", "Running agent-browser...");
  }

  const outputText = getPrimaryTextContent(result);
  const failureCategoryNotice = formatModelVisibleFailureCategoryNotice(result.details);
  const outputLines = colorizeToolOutputLines(outputText, theme, isError);
  if (failureCategoryNotice && outputLines.length > 0) {
    outputLines.unshift(theme.fg("error", failureCategoryNotice), "");
  }
  if (outputLines.length === 0) {
    const summary = getRenderedSummary(result.details, isError);
    return isError ? theme.fg("error", summary) : theme.fg("success", summary);
  }

  return `\n${outputLines.join("\n")}`;
}

function getRenderedSummary(details: HostValue, isError: boolean): string {
  const fallback = isError ? "agent-browser failed" : "Done";
  const record = isRecord(details) ? details : undefined;
  const rawSummary = hasRuntimeType(record?.summary, "string") ? record.summary : fallback;
  const sanitizedSummary = sanitizeDisplayText(rawSummary).trim();
  return sanitizedSummary.length > 0 ? sanitizedSummary : fallback;
}

function formatModelVisibleFailureCategoryNotice(details: HostValue): string | undefined {
  if (!isRecord(details) || details.resultCategory !== "failure") return undefined;
  const failureCategory =
    hasRuntimeType(details.failureCategory, "string") && details.failureCategory.length > 0
      ? details.failureCategory
      : undefined;
  const diagnostic = parseAgentBrowserDiagnostic(details.diagnostic);
  return `Result category: failure${failureCategory ? `; failure_category: ${failureCategory}` : ""}${diagnostic ? `; diagnostic.code: ${diagnostic.code}; diagnostic.outcome: ${diagnostic.outcome}` : ""}; Pi tool is_error: true.`;
}

type AgentBrowserToolContent = AgentToolResult<unknown>["content"];
type AgentBrowserToolContentItem = AgentBrowserToolContent[number];

export type AgentBrowserToolResultPatch = {
  content?: AgentBrowserToolContent;
  isError?: boolean;
};

function agentBrowserToolResultRequestedJson(event: ToolResultEvent): boolean {
  const details = isRecord(event.details) ? event.details : undefined;
  const detailArgs = Array.isArray(details?.args) ? details.args : undefined;
  const inputArgs =
    isRecord(event.input) && Array.isArray(event.input.args) ? event.input.args : undefined;
  return detailArgs?.includes("--json") === true || inputArgs?.includes("--json") === true;
}

function agentBrowserToolResultHasParseableJsonContent(content: AgentBrowserToolContent): boolean {
  return content.some((item) => {
    if (item.type !== "text" || !hasRuntimeType(item.text, "string")) return false;
    const text = item.text.trim();
    if (text.length === 0) return false;
    try {
      JSON.parse(text);
      return true;
    } catch {
      return false;
    }
  });
}

function appendModelVisibleFailureCategoryNotice(
  content: AgentBrowserToolContent,
  notice: string,
): AgentBrowserToolContent | undefined {
  const noticeContent: AgentBrowserToolContentItem = { type: "text", text: notice };
  const textIndex = content.findIndex(
    (item) => item.type === "text" && hasRuntimeType(item.text, "string"),
  );
  if (textIndex === -1) return [noticeContent, ...content];
  const textItem = content[textIndex];
  if (
    textItem.type !== "text" ||
    !hasRuntimeType(textItem.text, "string") ||
    textItem.text.includes(notice)
  )
    return undefined;
  return content.map((item, index) =>
    index === textIndex ? { ...item, text: `${textItem.text}\n\n${notice}` } : item,
  );
}

export function buildAgentBrowserToolResultPatch(
  event: ToolResultEvent,
): AgentBrowserToolResultPatch | undefined {
  if (event.toolName !== "agent_browser") return undefined;
  const preservesParseableJson =
    agentBrowserToolResultRequestedJson(event) &&
    agentBrowserToolResultHasParseableJsonContent(event.content);
  const notice = preservesParseableJson
    ? undefined
    : formatModelVisibleFailureCategoryNotice(event.details);
  const content = notice
    ? appendModelVisibleFailureCategoryNotice(event.content, notice)
    : undefined;
  const shouldMarkError =
    isRecord(event.details) && event.details.resultCategory === "failure" && !event.isError;
  if (!shouldMarkError && !content) return undefined;
  if (content && shouldMarkError) return { content, isError: true };
  return content ? { content } : { isError: true };
}

export class AgentBrowserResultComponent {
  private expanded = false;
  private theme: Theme | undefined;
  private readonly text = new Text("", 0, 0);

  setState(value: string, expanded: boolean, theme: Theme): void {
    this.text.setText(value);
    this.expanded = expanded;
    this.theme = theme;
  }

  render(width: number): readonly string[] {
    const lines = this.text.render(width);
    if (this.expanded || lines.length <= TUI_COLLAPSED_OUTPUT_MAX_LINES) {
      return lines;
    }
    const theme = this.theme;
    if (!theme) {
      return lines.slice(0, TUI_COLLAPSED_OUTPUT_MAX_LINES);
    }
    const hiddenLineCount = lines.length - TUI_COLLAPSED_OUTPUT_MAX_LINES;
    return [
      ...lines.slice(0, TUI_COLLAPSED_OUTPUT_MAX_LINES),
      formatVisualTruncationNotice(hiddenLineCount, lines.length, theme, width),
    ];
  }

  invalidate(): void {
    this.text.invalidate();
  }
}
