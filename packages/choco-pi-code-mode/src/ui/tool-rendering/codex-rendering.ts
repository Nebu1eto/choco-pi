import { isString } from "../../value-guards.ts";
import { summarizeShellCommand, type ShellAction } from "../../shell/summary.ts";
import type { ExecCommandStatus } from "../../tools/exec/command-state.ts";

export interface RenderTheme {
  fg(role: string, text: string): string;
  bold(text: string): string;
}

export function renderExecCommandCall(
  command: string,
  state: ExecCommandStatus,
  theme: RenderTheme,
  expanded = false,
): string {
  if (expanded) return renderCommandText(command, state, theme, true);
  const summary = summarizeShellCommand(command);
  return summary.maskAsExplored
    ? renderExplorationText([summary.actions], state, theme)
    : renderCommandText(command, state, theme);
}

export function renderGroupedExecCommandCall(
  actionGroups: ShellAction[][],
  state: ExecCommandStatus,
  theme: RenderTheme,
): string {
  return renderExplorationText(actionGroups, state, theme);
}

export function renderWriteStdinCall(
  sessionId: number | string,
  input: string | undefined,
  command: string | undefined,
  theme: RenderTheme,
): string {
  const interacted = isString(input) && input.length > 0;
  const marker = interacted ? "↳ " : "• ";
  const title = interacted
    ? "Interacted with background terminal"
    : "Waited for background terminal";
  let text = `${theme.fg("dim", marker)}${theme.bold(title)}`;
  const commandPreview = formatCommandPreview(command);
  if (commandPreview) {
    text += `${theme.fg("dim", " · ")}${theme.fg("muted", commandPreview)}`;
  }
  if (!commandPreview) {
    text += `${theme.fg("dim", " ")}${theme.fg("muted", `#${sessionId}`)}`;
  }
  return text;
}

function renderExplorationText(
  actionGroups: ShellAction[][],
  state: ExecCommandStatus,
  theme: RenderTheme,
): string {
  const header = state === "running" ? "Exploring" : "Explored";
  let text = `${theme.fg("dim", "•")} ${theme.bold(header)}`;

  for (const [index, line] of coalesceReadGroups(actionGroups).map(formatActionLine).entries()) {
    const prefix = index === 0 ? "  └ " : "    ";
    text += `\n${theme.fg("dim", prefix)}${theme.fg("accent", line.title)} ${theme.fg("muted", line.body)}`;
  }

  return text;
}

function renderCommandText(
  command: string,
  state: ExecCommandStatus,
  theme: RenderTheme,
  expanded = false,
): string {
  const verb = state === "running" ? "Running" : "Ran";
  let text = `${theme.fg("dim", "•")} ${theme.bold(verb)}`;
  for (const [index, line] of formatCommandLines(command, expanded).entries()) {
    const prefix = index === 0 ? "  └ " : "    ";
    text += `\n${theme.fg("dim", prefix)}${theme.fg("accent", line)}`;
  }
  return text;
}

function formatCommandLines(command: string, expanded: boolean, maxLines = 5): string[] {
  const lines = command
    .replace(/\t/g, "   ")
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line, index, all) => line.length > 0 || (index > 0 && index < all.length - 1));
  const visible = expanded ? lines : lines.slice(0, maxLines).map((line) => shortenLine(line));
  if (!expanded && lines.length > maxLines) {
    visible.push("...");
  }
  return visible.length > 0 ? visible : [""];
}

function shortenLine(line: string, max = 100): string {
  const trimmed = line.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max - 3)}...`;
}

function shortenCommand(command: string, max = 100): string {
  const trimmed = command.replace(/\s+/g, " ").trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max - 3)}...`;
}

function formatCommandPreview(command: string | undefined): string | undefined {
  if (!command) return undefined;
  const singleLine = command.replace(/\s+/g, " ").trim();
  if (singleLine.length === 0) return undefined;
  return shortenCommand(singleLine, 80);
}

interface ActionLine {
  title: string;
  body: string;
}

function formatActionLine(action: ShellAction): ActionLine {
  if (action.kind === "read") {
    return { title: "Read", body: formatReadLabel(action) } satisfies ActionLine;
  }
  if (action.kind === "list") {
    return { title: "List", body: action.path ?? action.command } satisfies ActionLine;
  }
  if (action.kind === "search") {
    if (action.query && action.path) {
      return { title: "Search", body: `${action.query} in ${action.path}` } satisfies ActionLine;
    }
    if (action.query) {
      return { title: "Search", body: action.query } satisfies ActionLine;
    }
    return { title: "Search", body: action.command } satisfies ActionLine;
  }
  return { title: "Run", body: action.command } satisfies ActionLine;
}

function formatReadLabel(action: Extract<ShellAction, { kind: "read" }>): string {
  const skillName = skillNameFromSkillPath(action.path);
  return skillName ? `${skillName} skill` : action.name;
}

function skillNameFromSkillPath(path: string): string | undefined {
  const normalized = path.replace(/\\/g, "/");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.at(-1) !== "SKILL.md") return undefined;
  if (parts.at(-3) !== "skills") return undefined;
  const skillDir = parts.at(-2);
  return skillDir && skillDir !== ".system" ? skillDir : undefined;
}

type ReadAction = Extract<ShellAction, { kind: "read" }>;

function isReadAction(action: ShellAction): action is ReadAction {
  return action.kind === "read";
}

function coalesceReadGroups(actionGroups: ShellAction[][]): ShellAction[] {
  const flattened: ShellAction[] = [];
  let index = 0;
  while (index < actionGroups.length) {
    const actions = actionGroups[index]!;
    if (!actions.every(isReadAction)) {
      flattened.push(...actions);
      index += 1;
      continue;
    }
    const run = collectReadRun(actionGroups, index);
    if (run.reads.length > 0) flattened.push(mergeReadActions(run.reads));
    index = run.nextIndex;
  }
  return flattened;
}

interface ReadRun {
  reads: ReadAction[];
  nextIndex: number;
}

function collectReadRun(actionGroups: ShellAction[][], start: number): ReadRun {
  const reads: ReadAction[] = [];
  const seenPaths = new Set<string>();
  let index = start;
  for (; index < actionGroups.length; index += 1) {
    const readActions = actionGroups[index]!;
    if (!readActions.every(isReadAction)) break;
    for (const action of readActions) {
      if (seenPaths.has(action.path)) continue;
      seenPaths.add(action.path);
      reads.push(action);
    }
  }
  return { reads, nextIndex: index };
}

function duplicatedReadLabels(reads: ReadAction[]): Set<string> {
  const duplicateLabels = new Set<string>();
  const seenLabels = new Set<string>();
  for (const read of reads) {
    const label = formatReadLabel(read);
    if (seenLabels.has(label)) duplicateLabels.add(label);
    seenLabels.add(label);
  }
  return duplicateLabels;
}

function mergeReadActions(reads: ReadAction[]): ReadAction {
  const duplicateLabels = duplicatedReadLabels(reads);
  const labels = reads.map((read) => {
    const label = formatReadLabel(read);
    return duplicateLabels.has(label) ? read.path : label;
  });
  return {
    kind: "read",
    command: labels.join(" && "),
    name: labels.join(", "),
    path: "",
  };
}
