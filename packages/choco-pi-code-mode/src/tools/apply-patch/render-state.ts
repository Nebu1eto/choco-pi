import type { BoundaryValue } from "../boundary.ts";
import { isBoundaryArray, isNumberValue, isObjectValue, isStringValue } from "../boundary.ts";
import type { ExecutePatchResult } from "../../patch/types.ts";
import {
  formatApplyPatchCollapsedDiff,
  formatApplyPatchSummary,
  renderApplyPatchCall,
} from "./rendering.ts";

interface ApplyPatchRenderState {
  cwd: string;
  patchText: string;
  collapsed: string;
  collapsedDiff: string;
  expanded: string;
  status: "pending" | "partial_failure" | "failed";
  failedTargets?: string[] | undefined;
}

export interface ApplyPatchSuccessDetails {
  status: "success";
  result: ExecutePatchResult;
}

export interface ApplyPatchPartialFailureDetails {
  status: "partial_failure";
  result: ExecutePatchResult;
  failedTargets?: string[] | undefined;
}

export type ApplyPatchToolDetails = ApplyPatchSuccessDetails | ApplyPatchPartialFailureDetails;

const applyPatchRenderStates = new Map<string, ApplyPatchRenderState>();

export function isApplyPatchToolDetails(details: BoundaryValue): details is ApplyPatchToolDetails {
  if (!details || !isObjectValue(details)) return false;
  const record = details;
  if (record.status !== "success" && record.status !== "partial_failure") return false;
  const result = record.result;
  if (!result || !isObjectValue(result)) return false;
  const patchResult = result;
  if (
    !isStringArray(patchResult.changedFiles) ||
    !isStringArray(patchResult.createdFiles) ||
    !isStringArray(patchResult.deletedFiles) ||
    !isStringArray(patchResult.movedFiles) ||
    !isNumberValue(patchResult.fuzz) ||
    !Number.isFinite(patchResult.fuzz)
  )
    return false;
  return (
    record.status === "success" ||
    record.failedTargets === undefined ||
    isStringArray(record.failedTargets)
  );
}

function isStringArray(value: BoundaryValue): value is string[] {
  return isBoundaryArray(value) && value.every((item) => isStringValue(item));
}

export function clearApplyPatchRenderState(): void {
  applyPatchRenderStates.clear();
}

export function setApplyPatchRenderState(
  toolCallId: string,
  patchText: string,
  cwd: string,
  status: "pending" | "partial_failure" | "failed" = "pending",
  failedTargets?: string[],
): void {
  const collapsed = formatApplyPatchSummary(patchText, cwd);
  const collapsedDiff = formatApplyPatchCollapsedDiff(patchText, cwd);
  const expanded = renderApplyPatchCall(patchText, cwd);
  applyPatchRenderStates.set(toolCallId, {
    cwd,
    patchText,
    collapsed,
    collapsedDiff,
    expanded,
    status,
    failedTargets,
  });
}

export function markApplyPatchPartialFailure(toolCallId: string, failedTargets?: string[]): void {
  markApplyPatchFailure(toolCallId, "partial_failure", failedTargets);
}

export function markApplyPatchFailure(
  toolCallId: string,
  status: "partial_failure" | "failed",
  failedTargets?: string[],
): void {
  const existing = applyPatchRenderStates.get(toolCallId);
  if (!existing) return;
  applyPatchRenderStates.set(toolCallId, { ...existing, status, failedTargets });
}

function markFailedTargetLine(line: string, failedTarget: string): string | undefined {
  const suffixMatch = / \(\+\d+ -\d+\)$/.exec(line);
  if (!suffixMatch) return undefined;
  const suffix = suffixMatch[0];
  const prefixAndTarget = line.slice(0, -suffix.length);
  const candidatePrefixes = [
    "• Edit partially failed ",
    "• Added ",
    "• Edited ",
    "• Deleted ",
    "  └ ",
    "    ",
  ];
  for (const prefix of candidatePrefixes) {
    if (prefixAndTarget === `${prefix}${failedTarget}`) {
      return `${prefix}${failedTarget} failed${suffix}`;
    }
  }
  return undefined;
}

type ForegroundTheme = { fg(role: string, text: string): string };

type ApplyPatchCallContext = {
  toolCallId?: string | undefined;
  cwd?: string | undefined;
  expanded?: boolean | undefined;
  argsComplete?: boolean | undefined;
  showCollapsedDiff?: boolean | undefined;
};

type PatchView = "expanded" | "collapsedDiff" | "collapsed";

const PATCH_VIEW_RENDERERS = {
  expanded: renderApplyPatchCall,
  collapsedDiff: formatApplyPatchCollapsedDiff,
  collapsed: formatApplyPatchSummary,
} satisfies Record<PatchView, (patchText: string, cwd: string | undefined) => string>;

function firstFailedTargetLine(line: string, failedTargets: string[]): string | undefined {
  for (const failedTarget of failedTargets) {
    const failedLine = markFailedTargetLine(line, failedTarget);
    if (failedLine) return failedLine;
  }
  return undefined;
}

function markFailedTargetLines(lines: string[], failedTargets: string[] | undefined): Set<number> {
  const failedLineIndexes = new Set<number>();
  if (!failedTargets) return failedLineIndexes;
  for (let i = 0; i < lines.length; i += 1) {
    const failedLine = firstFailedTargetLine(lines[i]!, failedTargets);
    if (failedLine === undefined) continue;
    lines[i] = failedLine;
    failedLineIndexes.add(i);
  }
  return failedLineIndexes;
}

function renderPartialFailureCall(
  text: string,
  theme: ForegroundTheme,
  failedTargets?: string[],
): string {
  const lines = text.split("\n");
  if (lines.length === 0) return theme.fg("warning", "• Edit partially failed");
  lines[0] = lines[0]!.replace(/^• (Added|Edited|Deleted)\b/, "• Edit partially failed");
  const failedLineIndexes = markFailedTargetLines(lines, failedTargets);
  return lines
    .map((line, index) => {
      if (failedLineIndexes.has(index)) return theme.fg("error", line);
      if (index === 0) return theme.fg("warning", line);
      return line;
    })
    .join("\n");
}

function renderFailedCall(text: string, theme: ForegroundTheme, failedTargets?: string[]): string {
  const lines = text.split("\n");
  if (lines.length === 0) return theme.fg("error", "• Edit failed");
  lines[0] = lines[0]!.replace(/^• (Added|Edited|Deleted)\b/, "• Edit failed");
  const failedLineIndexes = markFailedTargetLines(lines, failedTargets);
  return lines
    .map((line, index) =>
      failedLineIndexes.has(index) || index === 0 ? theme.fg("error", line) : line,
    )
    .join("\n");
}

function patchingLabel(theme: ForegroundTheme & { bold(text: string): string }): string {
  return `${theme.fg("dim", "•")} ${theme.bold("File: Patching")}`;
}

function renderBaseText(
  patchText: string,
  cached: ApplyPatchRenderState | undefined,
  context: ApplyPatchCallContext | undefined,
): string {
  const cwd = context?.cwd ?? cached?.cwd;
  const effectivePatchText = cached?.patchText ?? patchText;
  const view = selectPatchView(context);
  return cached?.[view] ?? PATCH_VIEW_RENDERERS[view](effectivePatchText, cwd);
}

function selectPatchView(context: ApplyPatchCallContext | undefined): PatchView {
  if (context?.expanded) return "expanded";
  if (context?.showCollapsedDiff) return "collapsedDiff";
  return "collapsed";
}

function renderFailureStatus(
  baseText: string,
  theme: ForegroundTheme,
  cached: ApplyPatchRenderState | undefined,
): string {
  if (cached?.status === "partial_failure") {
    return renderPartialFailureCall(baseText, theme, cached.failedTargets);
  }
  if (cached?.status === "failed") return renderFailedCall(baseText, theme, cached.failedTargets);
  return baseText;
}

export function renderApplyPatchCallFromState(
  args: { input?: unknown },
  theme: { fg(role: string, text: string): string; bold(text: string): string },
  context?: ApplyPatchCallContext,
): string {
  if (context?.argsComplete === false) return patchingLabel(theme);
  const patchText = isStringValue(args.input) ? args.input : "";
  if (patchText.trim().length === 0) return patchingLabel(theme);
  const cached = context?.toolCallId ? applyPatchRenderStates.get(context.toolCallId) : undefined;
  const baseText = renderBaseText(patchText, cached, context);
  if (baseText.trim().length === 0) {
    if (cached?.status === "failed") return theme.fg("error", "• Edit failed");
    return patchingLabel(theme);
  }
  return renderFailureStatus(baseText, theme, cached);
}

export function summarizePatchCounts(result: ExecutePatchResult): string {
  return [
    `changed ${result.changedFiles.length} file${result.changedFiles.length === 1 ? "" : "s"}`,
    `created ${result.createdFiles.length}`,
    `deleted ${result.deletedFiles.length}`,
    `moved ${result.movedFiles.length}`,
  ].join(", ");
}
