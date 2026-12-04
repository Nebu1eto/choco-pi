import { extractUpstreamCommandTokens } from "./argv-descriptor.ts";
import { isCloseAllCommand, isCloseCommand } from "./command-taxonomy.ts";
import type { RuntimeValue as HostValue } from "@choco-pi/shared/runtime-values";
import {
  hasRuntimeType,
  isRecord,
  isRuntimeArray,
  isString,
  type RuntimeRecord,
  type RuntimeValue,
} from "./parsing.ts";

export interface SuccessfulBatchCloseLifecycle {
  endsClosed: boolean;
  recordingClosedAfterBatch: boolean;
  statePath?: string;
}

interface BatchCloseTracker {
  sawClose: boolean;
  endsClosed: boolean;
  browserActiveAfterClose: boolean;
  recordingClosedAfterBatch: boolean;
  statePath: string | undefined;
}

function getRowResult(row: RuntimeRecord<RuntimeValue>): RuntimeRecord<RuntimeValue> | undefined {
  if (isRecord(row.result)) return row.result;
  if (isRecord(row.data)) return row.data;
  return undefined;
}

function getRowLifecycle(
  row: RuntimeRecord<RuntimeValue>,
): RuntimeRecord<RuntimeValue> | undefined {
  if (isRecord(row.lifecycle)) return row.lifecycle;
  const result = getRowResult(row);
  return isRecord(result?.lifecycle) ? result.lifecycle : undefined;
}

function getRowBrowserLaunched(row: RuntimeRecord<RuntimeValue>): boolean | undefined {
  const lifecycle = getRowLifecycle(row);
  const effectiveLaunch = isRecord(lifecycle?.effectiveLaunch)
    ? lifecycle.effectiveLaunch
    : undefined;
  return hasRuntimeType(effectiveLaunch?.browserLaunched, "boolean")
    ? effectiveLaunch.browserLaunched
    : undefined;
}

function getRowCommand(
  row: RuntimeRecord<RuntimeValue>,
  fallbackCommand: string[] | undefined,
): string[] | undefined {
  return isRuntimeArray(row.command) && row.command.every(isString) ? row.command : fallbackCommand;
}

export function batchHasSuccessfulCloseAll(
  data: HostValue,
  fallbackCommands: string[][] = [],
): boolean {
  if (!isRuntimeArray(data)) return false;
  return data.some((row, index) => {
    if (!isRecord(row) || row.success !== true) return false;
    const rowCommand = getRowCommand(row, fallbackCommands[index]);
    return rowCommand ? isCloseAllCommand(extractUpstreamCommandTokens(rowCommand)) : false;
  });
}

function markBrowserActiveAfterClose(tracker: BatchCloseTracker): void {
  tracker.endsClosed = false;
  tracker.browserActiveAfterClose = true;
}

function trackUnidentifiedRow(
  tracker: BatchCloseTracker,
  browserLaunched: boolean | undefined,
): void {
  if (!tracker.sawClose || browserLaunched === false) return;
  markBrowserActiveAfterClose(tracker);
  tracker.recordingClosedAfterBatch = false;
}

function trackSuccessfulClose(tracker: BatchCloseTracker, row: RuntimeRecord<RuntimeValue>): void {
  tracker.sawClose = true;
  tracker.endsClosed = true;
  tracker.browserActiveAfterClose = false;
  tracker.recordingClosedAfterBatch = true;
  const result = getRowResult(row);
  tracker.statePath = hasRuntimeType(result?.statePath, "string") ? result.statePath : undefined;
}

function trackRecordAfterClose(
  tracker: BatchCloseTracker,
  subcommand: string | undefined,
  stepSucceeded: boolean,
  browserLaunched: boolean | undefined,
): void {
  const relaunchesBrowser =
    browserLaunched === true || (subcommand === "stop" && browserLaunched === undefined);
  if (relaunchesBrowser) markBrowserActiveAfterClose(tracker);
  if (!stepSucceeded) return;
  if (subcommand === "stop") {
    tracker.recordingClosedAfterBatch = true;
    return;
  }
  const startsRecording = subcommand === "start" || subcommand === "restart";
  if (tracker.browserActiveAfterClose && startsRecording) tracker.recordingClosedAfterBatch = false;
}

function trackIdentifiedRow(
  tracker: BatchCloseTracker,
  row: RuntimeRecord<RuntimeValue>,
  rowCommand: string[],
  browserLaunched: boolean | undefined,
): void {
  const [command, subcommand] = extractUpstreamCommandTokens(rowCommand);
  const stepSucceeded = row.success === true;
  if (stepSucceeded && isCloseCommand(command)) {
    trackSuccessfulClose(tracker, row);
    return;
  }
  if (!tracker.sawClose) return;
  if (command === "record") {
    trackRecordAfterClose(tracker, subcommand, stepSucceeded, browserLaunched);
    return;
  }
  if (browserLaunched !== false) markBrowserActiveAfterClose(tracker);
}

export function getSuccessfulBatchCloseLifecycle(
  rows: HostValue,
  fallbackCommands: string[][] = [],
): SuccessfulBatchCloseLifecycle | undefined {
  if (!isRuntimeArray(rows)) return undefined;
  const tracker: BatchCloseTracker = {
    sawClose: false,
    endsClosed: false,
    browserActiveAfterClose: false,
    recordingClosedAfterBatch: false,
    statePath: undefined,
  };
  for (const [index, row] of rows.entries()) {
    if (!isRecord(row)) continue;
    const rowCommand = getRowCommand(row, fallbackCommands[index]);
    const browserLaunched = getRowBrowserLaunched(row);
    if (rowCommand) trackIdentifiedRow(tracker, row, rowCommand, browserLaunched);
    else trackUnidentifiedRow(tracker, browserLaunched);
  }
  if (!tracker.sawClose) return undefined;
  return {
    endsClosed: tracker.endsClosed,
    recordingClosedAfterBatch: tracker.recordingClosedAfterBatch,
    statePath: tracker.statePath,
  };
}
