import { isStringValue } from "../boundary.ts";
import { highlightCode } from "@earendil-works/pi-coding-agent";
import { type Component, Text } from "@earendil-works/pi-tui";
import type { CodeModeRenderTracker } from "./render-tracker.ts";
import { codeModeToolDisplayName } from "./tool-identity.ts";
import { codeDisplayDescription, describedTitle } from "./display-description.ts";
import type { CodeModeRenderContext, CodeModeRenderTheme, CodeModeToolMetadata } from "./types.ts";

const EXEC_SUMMARY = "Compose tools with JavaScript";

export type CodeModeToolLabelSource = () => readonly Pick<CodeModeToolMetadata, "name" | "label">[];

export function renderExecCall(
  args: { code?: unknown },
  theme: CodeModeRenderTheme,
  context: CodeModeRenderContext | undefined,
  tracker: CodeModeRenderTracker,
  labelSource?: CodeModeToolLabelSource,
): Component {
  tracker.register(context?.toolCallId, context?.invalidate);
  const code = isStringValue(args.code) ? args.code : "";
  const verb = execCallVerb(tracker.status(context?.toolCallId));
  const title = `${theme.fg("dim", "•")} ${theme.fg("toolTitle", theme.bold(`${verb} code`))}`;
  const description = codeDisplayDescription(code);
  const rest = context?.expanded
    ? expandedExecSource(code)
    : collapsedToolCalls(code, description, theme, labelSource);
  return describedTitle(
    title,
    description ?? EXEC_SUMMARY,
    (text) => theme.fg("muted", text),
    rest,
  );
}

function execCallVerb(status: ReturnType<CodeModeRenderTracker["status"]>): string {
  if (status === "running") return "Running";
  if (status === "yielded") return "Started";
  return "Ran";
}

function collapsedToolCalls(
  code: string,
  description: string | undefined,
  theme: CodeModeRenderTheme,
  labelSource: CodeModeToolLabelSource | undefined,
): string {
  if (description) return "";
  const names = customToolNames(code);
  if (names.length === 0) return "";
  const labels = calledToolLabels(names, labelSource);
  return `\n${theme.fg("dim", "  └ ")}${theme.fg("muted", "Calls ")}${theme.fg("accent", labels.join(" · "))}`;
}

function expandedExecSource(code: string): string {
  if (!code.trim() || /\btools\s*(?:\.|\[)/.test(code)) return "";
  return `\n\n${highlightCode(code, "javascript").join("\n")}`;
}

export function renderWaitCall(
  args: { cell_id?: unknown; terminate?: unknown },
  theme: CodeModeRenderTheme,
  context: CodeModeRenderContext | undefined,
  tracker: CodeModeRenderTracker,
): Text {
  tracker.register(context?.toolCallId, context?.invalidate);
  const done = tracker.status(context?.toolCallId) !== "running";
  const title = waitCallTitle(args.terminate === true, done);
  const cell = isStringValue(args.cell_id) ? ` #${args.cell_id}` : "";
  return new Text(
    `${theme.fg("dim", "•")} ${theme.fg("toolTitle", theme.bold(title))}${theme.fg("muted", cell)}`,
    0,
    0,
  );
}

function waitCallTitle(terminate: boolean, done: boolean): string {
  if (terminate) return done ? "Terminated code cell" : "Terminating code cell";
  return done ? "Waited for code cell" : "Waiting for code cell";
}

function calledToolLabels(
  names: string[],
  labelSource: CodeModeToolLabelSource | undefined,
): string[] {
  const labels = new Map<string, string | undefined>();
  try {
    for (const tool of labelSource?.() ?? []) labels.set(tool.name, tool.label);
  } catch {
    labels.clear();
  }
  return names.map((name) => codeModeToolDisplayName(name, labels.get(name)));
}

function customToolNames(code: string): string[] {
  const matches = [
    ...code.matchAll(/\btools\.([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g),
    ...code.matchAll(/\btools\s*\[\s*["']([A-Za-z_$][A-Za-z0-9_$]*)["']\s*\]\s*\(/g),
  ].sort((left, right) => left.index - right.index);
  const names: string[] = [];
  const seen = new Set<string>();
  for (const match of matches) {
    const name = match[1]!;
    if (seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}
