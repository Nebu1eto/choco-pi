import {
  AgentSession,
  type Theme,
  type ToolDefinition,
  type ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { type Component, Text } from "@earendil-works/pi-tui";
import {
  type BoundaryRecord,
  type BoundaryValue,
  isBoolean,
  isBoundaryRecord,
  isNumber,
  isString,
} from "./runtime-values.ts";
import { DEFAULT_TOOL_LABELS, resolveFinishedToolLabel, resolveToolLabel } from "./tool-labels.ts";

type RenderContextLike = {
  isPartial?: boolean | undefined;
  isError?: boolean | undefined;
  expanded?: boolean | undefined;
  lastComponent?: Component | undefined;
};

type ToolResultLike = {
  content: BoundaryValue[];
  details?: BoundaryValue | undefined;
};

type PatchedSessionPrototype = Omit<AgentSession, "getToolDefinition"> & {
  __chocoPiZentuiToolRenderingApplied?: boolean;
  getToolDefinition: (this: AgentSession, name: string) => ToolDefinition | undefined;
};

const decorations = new WeakMap<object, ToolDefinition>();

function compact(value: string, max = 120): string {
  const line = value.replace(/\s+/g, " ").trim();
  return line.length <= max ? line : `${line.slice(0, max - 3)}...`;
}

function record(value: BoundaryValue): BoundaryRecord | undefined {
  return isBoundaryRecord(value) ? value : undefined;
}

function stringField(value: BoundaryRecord | undefined, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const candidate = value?.[key];
    if (isString(candidate) && candidate.trim()) return candidate.trim();
  }
  return undefined;
}

function numberField(value: BoundaryRecord | undefined, key: string): number | undefined {
  const candidate = value?.[key];
  return isNumber(candidate) && Number.isFinite(candidate) ? candidate : undefined;
}

function booleanField(value: BoundaryRecord | undefined, key: string): boolean | undefined {
  const candidate = value?.[key];
  return isBoolean(candidate) ? candidate : undefined;
}

function arrayCount(value: BoundaryRecord | undefined, key: string): number | undefined {
  const candidate = value?.[key];
  return Array.isArray(candidate) ? candidate.length : undefined;
}

function join(parts: Array<string | undefined>): string {
  return parts.filter((part): part is string => Boolean(part)).join(" · ");
}

const TOOL_SEARCH_NAMES_SHOWN = 3;

function summarizeToolSearch(
  details: BoundaryRecord | undefined,
  result: ToolResultLike,
  expanded: boolean,
): string {
  const loaded = details?.loaded;
  if (Array.isArray(loaded)) {
    const names = loaded.filter(isString);
    if (names.length === 0) return "No matching tools";
    const shown = expanded ? names : names.slice(0, TOOL_SEARCH_NAMES_SHOWN);
    const rest = names.length - shown.length;
    return compact(
      `Loaded ${names.length} tool${names.length === 1 ? "" : "s"}: ${shown.join(", ")}${
        rest > 0 ? `, +${rest} more` : ""
      }`,
      expanded ? 2000 : 140,
    );
  }
  const legacy = join([
    arrayCount(details, "matches") === undefined
      ? undefined
      : `${arrayCount(details, "matches")} matches`,
    arrayCount(details, "added") ? `${arrayCount(details, "added")} activated` : undefined,
  ]);
  return legacy || semanticText(textContent(result), expanded) || "Completed";
}

function idSummary(
  args: BoundaryRecord | undefined,
  key: string,
  label: string,
): string | undefined {
  const id = stringField(args, key);
  return id ? `${label} ${compact(id, 48)}` : undefined;
}

function pathSummary(args: BoundaryRecord | undefined): string | undefined {
  const path = stringField(args, "path");
  if (path) return compact(path, 100);
  const paths = args?.paths;
  return Array.isArray(paths) ? `${paths.length} paths` : undefined;
}

type ToolArgs = BoundaryRecord | undefined;
type InputSummary = (args: ToolArgs) => string;

function compactField(args: ToolArgs, key: string, max: number, fallback = ""): string {
  return compact(stringField(args, key) ?? fallback, max);
}

function flag(args: ToolArgs, key: string, label: string): string | undefined {
  return booleanField(args, key) ? label : undefined;
}

function countLabel(args: ToolArgs, key: string, noun: string): string | undefined {
  const count = arrayCount(args, key);
  return count === undefined ? undefined : `${count} ${noun}`;
}

function nonEmptyCountLabel(args: ToolArgs, key: string, noun: string): string | undefined {
  const count = arrayCount(args, key);
  return count ? `${count} ${noun}` : undefined;
}

function limitLabel(args: ToolArgs): string | undefined {
  const limit = numberField(args, "limit");
  return limit ? `limit ${limit}` : undefined;
}

function prefixedField(
  args: ToolArgs,
  key: string,
  prefix: string,
  max: number,
): string | undefined {
  const value = stringField(args, key);
  return value ? `${prefix} ${compact(value, max)}` : undefined;
}

function suffixedNumber(
  args: ToolArgs,
  key: string,
  format: (value: number) => string,
): string | undefined {
  const value = numberField(args, key);
  return value === undefined ? undefined : format(value);
}

const AGENT_INPUT_SUMMARIES: [string, InputSummary][] = [
  ["tool_search", (args) => join([compactField(args, "query", 100), limitLabel(args)])],
  [
    "get_subagent_result",
    (args) =>
      join([
        idSummary(args, "agent_id", "Agent"),
        flag(args, "wait", "wait"),
        flag(args, "verbose", "verbose"),
      ]),
  ],
  [
    "agent_message",
    (args) =>
      join([
        idSummary(args, "to", "To"),
        stringField(args, "type"),
        flag(args, "wait_for_reply", "wait for reply"),
        compactField(args, "message", 90),
      ]),
  ],
  [
    "workflow_run",
    (args) =>
      join([
        stringField(args, "name"),
        countLabel(args, "steps", "steps"),
        flag(args, "dynamic", "dynamic"),
      ]),
  ],
  [
    "workflow_update",
    (args) =>
      join([
        idSummary(args, "workflow_id", "Workflow"),
        countLabel(args, "steps", "steps"),
        flag(args, "finish", "finish"),
      ]),
  ],
  [
    "get_workflow_result",
    (args) => join([idSummary(args, "workflow_id", "Workflow"), flag(args, "wait", "wait")]),
  ],
  ["workflow_cancel", (args) => idSummary(args, "workflow_id", "Workflow") ?? "Current workflow"],
];

const SESSION_INPUT_SUMMARIES: [string, InputSummary][] = [
  [
    "session_create",
    (args) =>
      join([
        stringField(args, "name") ?? "New conversation",
        stringField(args, "model"),
        stringField(args, "effort"),
        compactField(args, "initial_prompt", 80),
      ]),
  ],
  [
    "session_send",
    (args) =>
      join([
        idSummary(args, "session_id", "Session"),
        stringField(args, "mode"),
        compactField(args, "message", 80),
      ]),
  ],
  ["session_list", () => "Current project"],
  [
    "session_read",
    (args) =>
      join([
        idSummary(args, "session_id", "Session"),
        limitLabel(args),
        flag(args, "include_tools", "with tools"),
      ]),
  ],
  [
    "session_wait",
    (args) =>
      join([
        idSummary(args, "session_id", "Session"),
        suffixedNumber(args, "timeout_ms", (timeout) => `${timeout}ms`),
        stringField(args, "after_cursor") ? "after cursor" : undefined,
      ]),
  ],
  ["create_goal", (args) => compactField(args, "objective", 100)],
  [
    "update_goal",
    (args) =>
      join([
        stringField(args, "status"),
        compactField(args, "reason", 60),
        prefixedField(args, "objective", "objective", 70),
      ]) || "Current goal",
  ],
  ["get_goal", () => "Current goal"],
];

function searchQueryLabel(args: ToolArgs): string {
  const queries = arrayCount(args, "queries");
  return queries ? `${queries} queries` : compactField(args, "query", 100);
}

const RESEARCH_INPUT_SUMMARIES: [string, InputSummary][] = [
  ["web_search", (args) => join([searchQueryLabel(args), stringField(args, "provider")])],
  [
    "source_check",
    (args) =>
      join([compactField(args, "claim", 100), nonEmptyCountLabel(args, "queries", "queries")]),
  ],
  [
    "fetch_content",
    (args) =>
      join([
        nonEmptyCountLabel(args, "urls", "URLs") ?? compactField(args, "url", 100),
        stringField(args, "mode"),
      ]),
  ],
  [
    "get_search_content",
    (args) =>
      join([compactField(args, "response_id", 48), prefixedField(args, "find_text", "find", 60)]),
  ],
];

const CODE_INPUT_SUMMARIES: [string, InputSummary][] = [
  ["symbol_search", (args) => join([compactField(args, "query", 100), stringField(args, "lang")])],
  [
    "project_report",
    (args) =>
      join([compactField(args, "focus", 90, "Project structure"), stringField(args, "view")]),
  ],
  ["module_report", (args) => join([pathSummary(args), compactField(args, "focus", 70)])],
  ["read_symbol", (args) => join([pathSummary(args), stringField(args, "symbol")])],
  [
    "read_enclosing",
    (args) => join([pathSummary(args), suffixedNumber(args, "line", (line) => `line ${line}`)]),
  ],
  [
    "lsp_diagnostics",
    (args) =>
      join([pathSummary(args), stringField(args, "severity"), stringField(args, "server_scope")]),
  ],
  [
    "diagnostics_report",
    (args) =>
      join([
        stringField(args, "mode") ?? "delta",
        pathSummary(args),
        stringField(args, "severity"),
      ]),
  ],
];

const TOOL_INPUT_SUMMARIES = new Map<string, InputSummary>([
  ...AGENT_INPUT_SUMMARIES,
  ...SESSION_INPUT_SUMMARIES,
  ...RESEARCH_INPUT_SUMMARIES,
  ...CODE_INPUT_SUMMARIES,
]);

function summarizeMcpInput(name: string): string {
  const [server, ...tool] = name.slice("mcp__".length).split("__");
  return join([server, readableKey(tool.join("__"))]);
}

export function summarizeToolInput(name: string, value: BoundaryValue): string {
  if (name.startsWith("mcp__")) return summarizeMcpInput(name);
  return TOOL_INPUT_SUMMARIES.get(name)?.(record(value)) ?? "";
}

function textContent(result: ToolResultLike): string {
  return result.content
    .flatMap((item) => {
      const entry = record(item);
      return entry?.type === "text" && isString(entry.text) ? [entry.text] : [];
    })
    .join("\n");
}

function parseJsonText(text: string): BoundaryValue | undefined {
  const trimmed = text.trim();
  const starts = [trimmed.indexOf("{"), trimmed.indexOf("[")].filter((index) => index >= 0);
  const start = starts.length > 0 ? Math.min(...starts) : -1;
  if (start < 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed.slice(start));
    return parsed;
  } catch {
    return undefined;
  }
}

function readableKey(key: string): string {
  return key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " ");
}

function scalar(value: BoundaryValue): string | undefined {
  if (isString(value)) return compact(value, 80);
  if (isNumber(value) || isBoolean(value)) return String(value);
  return undefined;
}

function summarizeRecord(value: BoundaryRecord): string {
  const parts: string[] = [];
  for (const key of [
    "status",
    "name",
    "workflowId",
    "workflow_id",
    "sessionId",
    "session_id",
    "id",
    "model",
    "delivered",
    "error",
  ]) {
    const rendered = scalar(value[key]);
    if (rendered) parts.push(`${readableKey(key)} ${rendered}`);
  }
  for (const key of [
    "steps",
    "items",
    "messages",
    "matches",
    "added",
    "sessions",
    "sources",
    "passages",
  ]) {
    const count = Array.isArray(value[key]) ? value[key].length : undefined;
    if (count !== undefined) parts.push(`${count} ${readableKey(key)}`);
  }
  for (const key of [
    "sourceCount",
    "source_count",
    "passageCount",
    "passage_count",
    "messageCount",
    "message_count",
  ]) {
    const count = numberField(value, key);
    if (count !== undefined) parts.push(`${readableKey(key)} ${count}`);
  }
  for (const key of ["changed", "timedOut", "timed_out", "dynamic", "sealed"]) {
    const flag = booleanField(value, key);
    if (flag !== undefined) parts.push(`${readableKey(key)} ${flag ? "yes" : "no"}`);
  }
  return parts.slice(0, 4).join(" · ");
}

function semanticText(text: string, expanded: boolean): string {
  const parsed = parseJsonText(text);
  if (Array.isArray(parsed)) return `${parsed.length} items`;
  const parsedRecord = record(parsed);
  if (parsedRecord) return summarizeRecord(parsedRecord) || "Completed";
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("```"));
  return lines
    .slice(0, expanded ? 8 : 2)
    .map((line) => compact(line, 140))
    .join("\n");
}

function errorText(text: string, expanded: boolean): string {
  if (expanded) return text.trim();
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(0, 2)
    .map((line) => compact(line, 140))
    .join("\n");
}

type ResultContext = {
  readonly name: string;
  readonly result: ToolResultLike;
  readonly details: BoundaryRecord | undefined;
  readonly expanded: boolean;
  readonly isError: boolean;
};

function summarizeSourceCheck(details: BoundaryRecord | undefined): string {
  return (
    join([
      suffixedNumber(details, "sourceCount", (count) => `${count} sources`),
      suffixedNumber(details, "passageCount", (count) => `${count} passages`),
      idSummary(details, "responseId", "Response"),
    ]) || "Source check complete"
  );
}

function summarizeGoalResult(context: ResultContext): string {
  if (context.isError) {
    return errorText(textContent(context.result), context.expanded) || "Goal tool failed";
  }
  const goal = record(context.details?.goal);
  if (!goal) return "No goal";
  const status = stringField(goal, "status");
  const pauseReason = status === "paused" ? stringField(goal, "pause_reason") : undefined;
  return join([
    status,
    pauseReason ? compact(pauseReason, 60) : undefined,
    compactField(goal, "objective", 110),
  ]);
}

function summarizeSpecialResult(context: ResultContext): string | undefined {
  const { name, result, details } = context;
  if (name === "tool_search") return summarizeToolSearch(details, result, context.expanded);
  if (name === "source_check") return summarizeSourceCheck(details);
  if (name === "session_list" && Array.isArray(result.details)) {
    return `${result.details.length} conversations`;
  }
  if (name.startsWith("session_") && details) {
    return summarizeRecord(details) || "Session operation complete";
  }
  if (name.endsWith("goal")) return summarizeGoalResult(context);
  return undefined;
}

export function summarizeToolResult(
  name: string,
  result: ToolResultLike,
  expanded = false,
  isError = false,
): string {
  const details = record(result.details);
  const special = summarizeSpecialResult({ name, result, details, expanded, isError });
  if (special !== undefined) return special;
  const detailSummary = details ? summarizeRecord(details) : "";
  if (detailSummary) return detailSummary;
  return semanticText(textContent(result), expanded) || "Completed";
}

function callRenderer(name: string) {
  return (args: BoundaryValue, theme: Theme, context: RenderContextLike): Component => {
    const label =
      context.isPartial === false ? resolveFinishedToolLabel(name) : resolveToolLabel(name);
    const summary = summarizeToolInput(name, args);
    let text = `${theme.fg("dim", "•")} ${theme.fg("toolTitle", theme.bold(label))}`;
    if (summary) text += `\n${theme.fg("dim", "  └ ")}${theme.fg("accent", summary)}`;
    return new Text(text, 0, 0);
  };
}

function resultRenderer(name: string) {
  return (
    result: ToolResultLike,
    options: ToolRenderResultOptions,
    theme: Theme,
    context: RenderContextLike,
  ): Component => {
    const summary = summarizeToolResult(name, result, options.expanded, context.isError === true);
    return new Text(theme.fg(context.isError ? "error" : "toolOutput", summary), 4, 0);
  };
}

export function decorateToolDefinition(definition: ToolDefinition): ToolDefinition {
  if (!Object.hasOwn(DEFAULT_TOOL_LABELS, definition.name)) return definition;
  if (definition.renderCall && definition.renderResult) return definition;
  const cached = decorations.get(definition);
  if (cached) return cached;

  const next: ToolDefinition = { ...definition };
  next.renderCall ??= callRenderer(definition.name);
  next.renderResult ??= resultRenderer(definition.name);
  decorations.set(definition, next);
  return next;
}

export function installToolRendering(): void {
  // SAFETY: AgentSession owns getToolDefinition; this guarded patch changes rendering metadata only.
  const prototype = AgentSession.prototype as PatchedSessionPrototype;
  if (prototype.__chocoPiZentuiToolRenderingApplied) return;
  const getToolDefinition = prototype.getToolDefinition;
  prototype.getToolDefinition = function getZentuiToolDefinition(
    this: AgentSession,
    name: string,
  ): ToolDefinition | undefined {
    const definition = getToolDefinition.call(this, name);
    if (!definition) return definition;
    try {
      return decorateToolDefinition(definition);
    } catch {
      return definition;
    }
  };
  prototype.__chocoPiZentuiToolRenderingApplied = true;
}
