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
  const status = tracker.status(context?.toolCallId);
  const verb = status === "running" ? "Running" : status === "yielded" ? "Started" : "Ran";
  const title = `${theme.fg("dim", "•")} ${theme.fg("toolTitle", theme.bold(`${verb} code`))}`;
  const description = codeDisplayDescription(code);
  let rest = "";
  const names = customToolNames(code);
  const orchestratesTools = /\btools\s*(?:\.|\[)/.test(code);
  if (!context?.expanded && !description && names.length > 0) {
    const labels = calledToolLabels(names, labelSource);
    rest += `\n${theme.fg("dim", "  └ ")}${theme.fg("muted", "Calls ")}${theme.fg("accent", labels.join(" · "))}`;
  }
  if (context?.expanded && code.trim() && !orchestratesTools)
    rest += `\n\n${highlightCode(code, "javascript").join("\n")}`;
  return describedTitle(
    title,
    description ?? EXEC_SUMMARY,
    (text) => theme.fg("muted", text),
    rest,
  );
}

export function renderWaitCall(
  args: { cell_id?: unknown; terminate?: unknown },
  theme: CodeModeRenderTheme,
  context: CodeModeRenderContext | undefined,
  tracker: CodeModeRenderTracker,
): Text {
  tracker.register(context?.toolCallId, context?.invalidate);
  const done = tracker.status(context?.toolCallId) !== "running";
  const terminate = args.terminate === true;
  const title = terminate
    ? done
      ? "Terminated code cell"
      : "Terminating code cell"
    : done
      ? "Waited for code cell"
      : "Waiting for code cell";
  const cell = isStringValue(args.cell_id) ? ` #${args.cell_id}` : "";
  return new Text(
    `${theme.fg("dim", "•")} ${theme.fg("toolTitle", theme.bold(title))}${theme.fg("muted", cell)}`,
    0,
    0,
  );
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
  ].sort((left, right) => (left.index ?? 0) - (right.index ?? 0));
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
