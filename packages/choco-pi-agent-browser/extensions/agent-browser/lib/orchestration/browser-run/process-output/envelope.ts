import { rm } from "node:fs/promises";

import {
  batchHasSuccessfulCloseAll,
  getSuccessfulBatchCloseLifecycle,
} from "../../../batch-lifecycle.ts";
import { isCloseAllCommand, isCloseCommand } from "../../../command-taxonomy.ts";
import {
  hasRuntimeType,
  isRecord,
  isRuntimeArray,
  type RuntimeRecord,
  type RuntimeValue,
} from "../../../parsing.ts";
import { runAgentBrowserProcess } from "../../../process.ts";
import type { AgentBrowserEnvelope } from "../../../results/contracts.ts";
import { parseAgentBrowserEnvelope } from "../../../results/envelope.ts";
import { formatAsStringConversion } from "../../../results/text.ts";
import { extractUpstreamCommandTokens } from "../../../runtime.ts";
import type { SnapshotRevisionContext } from "../../../snapshot-revisions.ts";
import { getUpstreamEffectiveBatchSteps } from "../../batch-stdin.ts";
import { redactEnvelopeExactValues } from "../final-result.ts";
import { repairScreenshotData } from "../prepare.ts";
import { getSessionContextKey, unwrapPinnedSessionBatchEnvelope } from "../session-state.ts";
import type {
  BatchCommandStep,
  ParseFailureOutput,
  ScreenshotArtifactRequest,
  ScreenshotPathRequest,
} from "../types.ts";
import type { OutputRun } from "./run-context.ts";
import {
  asSnapshotRuntimeValue,
  getEffectiveSnapshotOptions,
  normalizeSnapshotEnvelopeForBrowserRun,
} from "./snapshot-normalization.ts";

export interface ReportedScreenshotRequests {
  batchScreenshotArtifactRequests?: Array<ScreenshotArtifactRequest | undefined>;
  screenshotArtifactRequest?: ScreenshotArtifactRequest;
}

export interface BatchCloseFacts {
  batchCommandSteps: BatchCommandStep[];
  directCloseAllRequested: boolean;
  nestedBatchClose: ReturnType<typeof getSuccessfulBatchCloseLifecycle> | undefined;
  nestedBatchClosed: boolean;
  nestedBatchClosesAll: boolean;
  nestedBatchRemainsActive: boolean;
  rawCloseStatePath: string | undefined;
}

export interface ProcessOutcomeFacts {
  inspectionText: string | undefined;
  parseFailureOutput: ParseFailureOutput;
  parseSucceeded: boolean;
  plainTextInspection: boolean;
  processSucceeded: boolean;
}

export async function parseProcessEnvelope(run: OutputRun): Promise<void> {
  const { prepared, processResult } = run;
  const parsed = await parseAgentBrowserEnvelope({
    stdout: processResult.stdout,
    stdoutPath: processResult.stdoutSpillPath,
  });
  run.parseError = parsed.parseError;
  run.envelope = parsed.envelope;
  if (!prepared.pinnedBatchUnwrapMode) return;
  const pinnedBatchResult = unwrapPinnedSessionBatchEnvelope({
    envelope: parsed.envelope,
    includeNavigationSummary: prepared.includePinnedNavigationSummary,
    mode: prepared.pinnedBatchUnwrapMode,
  });
  run.parseError = pinnedBatchResult.parseError ?? run.parseError;
  run.envelope = pinnedBatchResult.envelope ?? run.envelope;
  run.navigationSummary = pinnedBatchResult.navigationSummary;
}

function readSnapshotOrigin(run: OutputRun, envelope: AgentBrowserEnvelope): string | undefined {
  const responseData = asSnapshotRuntimeValue(envelope.data);
  return isRecord(responseData) && hasRuntimeType(responseData.origin, "string")
    ? responseData.origin
    : run.prepared.priorSessionTabTarget?.url;
}

function buildSnapshotRefreshArgs(
  tokens: string[],
  namespace: string | undefined,
  sessionName: string,
): string[] {
  return [
    "--json",
    ...(namespace ? ["--namespace", namespace] : []),
    "--session",
    sessionName,
    ...tokens.filter((token) => token !== "--full"),
    "--full",
  ];
}

function resolveSnapshotRevisionScope(run: OutputRun, envelope: AgentBrowserEnvelope) {
  const { input, plan, prepared, state } = run;
  const tokens = prepared.commandTokens;
  const options = getEffectiveSnapshotOptions(tokens);
  const sessionName = plan.sessionName ?? state.managedSessionName;
  const namespace = plan.namespace;
  const sessionKey = getSessionContextKey(sessionName, namespace) ?? sessionName;
  const identity = input.snapshotIdentityBySession.get(sessionKey) ?? {
    documentGeneration: 1,
    tabGeneration: 1,
  };
  input.snapshotIdentityBySession.set(sessionKey, identity);
  const origin = readSnapshotOrigin(run, envelope);
  const context: SnapshotRevisionContext | undefined = origin
    ? {
        document: `${sessionKey}:document:${identity.documentGeneration}`,
        namespace,
        options,
        session: sessionName,
        tab: `${sessionKey}:tab:${identity.tabGeneration}`,
        url: origin,
      }
    : undefined;
  return {
    context,
    refreshArgs: buildSnapshotRefreshArgs(tokens, namespace, sessionName),
    sessionKey,
  };
}

export async function normalizeSnapshotEnvelope(run: OutputRun): Promise<void> {
  const { cwd, envelope, input, prepared, signal, state } = run;
  if (!envelope || run.command !== "snapshot" || !envelope.success) return;
  const { context, refreshArgs, sessionKey } = resolveSnapshotRevisionScope(run, envelope);
  run.envelope = await normalizeSnapshotEnvelopeForBrowserRun({
    cleanupRefresh: async (refresh) => {
      if (refresh.stdoutSpillPath)
        await rm(refresh.stdoutSpillPath, { force: true }).catch(() => undefined);
    },
    context,
    envelope,
    isCurrent: () =>
      state.sessionPageState.isCurrentUpdate(input.sessionPageStateUpdate, sessionKey),
    parseRefresh: (refresh) =>
      parseAgentBrowserEnvelope({
        stdout: refresh.stdout,
        stdoutPath: refresh.stdoutSpillPath,
      }),
    refreshArgs,
    runRefresh: (args) =>
      runAgentBrowserProcess({
        args,
        cwd,
        managedSessionRestoreState: state.managedSessionRestoreState,
        ownedManagedSession: prepared.ownedManagedSessionContext !== undefined,
        signal,
        timeoutMs: prepared.processTimeoutMs,
      }),
    store: input.snapshotRevisionStore,
  });
}

async function repairScreenshotArtifact(options: {
  cwd: string;
  envelope?: AgentBrowserEnvelope;
  request?: ScreenshotPathRequest;
}): Promise<{ envelope?: AgentBrowserEnvelope; request?: ScreenshotArtifactRequest }> {
  const { cwd, envelope, request } = options;
  if (!request || !envelope || !isRecord(envelope.data)) return { envelope, request };
  const repaired = await repairScreenshotData({ cwd, data: envelope.data, request });
  return { envelope: { ...envelope, data: repaired.data }, request: repaired.request };
}

async function repairBatchScreenshotArtifacts(options: {
  cwd: string;
  envelope?: AgentBrowserEnvelope;
  requests?: Array<ScreenshotPathRequest | undefined>;
}): Promise<{
  envelope?: AgentBrowserEnvelope;
  requests?: Array<ScreenshotArtifactRequest | undefined>;
}> {
  const { cwd, envelope, requests } = options;
  if (
    !envelope ||
    !isRuntimeArray(envelope.data) ||
    !requests?.some((request) => request !== undefined)
  )
    return { envelope, requests };
  const repairedRequests: Array<ScreenshotArtifactRequest | undefined> = [];
  const repairedData = await Promise.all(
    envelope.data.map(async (item, index) => {
      const request = requests[index];
      if (!request || !isRecord(item) || !isRecord(item.result)) return item;
      const step: RuntimeRecord<RuntimeValue> = item;
      const repaired = await repairScreenshotData({ cwd, data: item.result, request });
      repairedRequests[index] = repaired.request;
      return { ...step, result: repaired.data };
    }),
  );
  return { envelope: { ...envelope, data: repairedData }, requests: repairedRequests };
}

export async function repairReportedScreenshots(
  run: OutputRun,
): Promise<ReportedScreenshotRequests> {
  const { cwd, prepared } = run;
  const repairedScreenshot = await repairScreenshotArtifact({
    cwd,
    envelope: run.envelope,
    request: prepared.preparedArgs.screenshotPathRequest,
  });
  run.envelope = repairedScreenshot.envelope;
  const repairedBatchScreenshots = await repairBatchScreenshotArtifacts({
    cwd,
    envelope: run.envelope,
    requests: prepared.preparedArgs.batchScreenshotPathRequests,
  });
  run.envelope = repairedBatchScreenshots.envelope;
  return {
    batchScreenshotArtifactRequests: repairedBatchScreenshots.requests,
    screenshotArtifactRequest: repairedScreenshot.request,
  };
}

function readCloseStatePath(
  run: OutputRun,
  nestedBatchClose: BatchCloseFacts["nestedBatchClose"],
): string | undefined {
  const data = run.envelope?.data;
  return isCloseCommand(run.command) && isRecord(data) && hasRuntimeType(data.statePath, "string")
    ? data.statePath
    : nestedBatchClose?.statePath;
}

export function describeBatchClose(run: OutputRun): BatchCloseFacts {
  const { prepared } = run;
  const isBatch = run.command === "batch";
  const data = run.envelope?.data;
  const batchCommandSteps = isBatch
    ? getUpstreamEffectiveBatchSteps(prepared.commandTokens, prepared.runtimeToolStdin)
    : [];
  const nestedBatchClose = isBatch
    ? getSuccessfulBatchCloseLifecycle(data, batchCommandSteps)
    : undefined;
  return {
    batchCommandSteps,
    directCloseAllRequested: isCloseAllCommand(
      extractUpstreamCommandTokens(prepared.commandTokens),
    ),
    nestedBatchClose,
    nestedBatchClosed: nestedBatchClose?.endsClosed === true,
    nestedBatchClosesAll: isBatch && batchHasSuccessfulCloseAll(data, batchCommandSteps),
    nestedBatchRemainsActive: nestedBatchClose?.endsClosed === false,
    rawCloseStatePath: readCloseStatePath(run, nestedBatchClose),
  };
}

export function redactSensitiveEnvelopeValues(run: OutputRun): void {
  const { exactSensitiveValues } = run.prepared;
  if (run.envelope && exactSensitiveValues.length > 0)
    run.envelope = redactEnvelopeExactValues(run.envelope, exactSensitiveValues);
}

function getEnvelopeErrorString(envelope: AgentBrowserEnvelope | undefined): string | undefined {
  if (!envelope?.error) return undefined;
  if (hasRuntimeType(envelope.error, "string")) return envelope.error;
  if (isRecord(envelope.error) && hasRuntimeType(envelope.error.message, "string"))
    return envelope.error.message;
  return formatAsStringConversion(envelope.error);
}

const STREAM_ALREADY_ENABLED_MESSAGES = new Set([
  "streaming is already enabled for this session",
  "streaming is already enabled",
  "stream already enabled",
]);

function isStreamEnableAlreadyEnabledNoop(run: OutputRun, processSucceeded: boolean): boolean {
  if (
    !processSucceeded ||
    run.command !== "stream" ||
    run.subcommand !== "enable" ||
    run.envelope?.success !== false
  )
    return false;
  const message = (getEnvelopeErrorString(run.envelope) ?? "")
    .trim()
    .replace(/[.!]+$/, "")
    .toLowerCase();
  return STREAM_ALREADY_ENABLED_MESSAGES.has(message);
}

function acknowledgeStreamAlreadyEnabled(run: OutputRun, processSucceeded: boolean): void {
  if (!isStreamEnableAlreadyEnabledNoop(run, processSucceeded)) return;
  run.envelope = {
    success: true,
    data: {
      alreadyEnabled: true,
      enabled: true,
      message: getEnvelopeErrorString(run.envelope) ?? "Stream already enabled",
    },
  };
}

function buildParseFailureOutput(run: OutputRun): ParseFailureOutput {
  return run.parseError && run.processResult.stdoutSpillPath
    ? {
        fullOutputUnavailable:
          "Malformed upstream output was discarded because it may contain sensitive browser data.",
      }
    : {};
}

export function settleProcessOutcome(run: OutputRun): ProcessOutcomeFacts {
  const { plan, processResult } = run;
  const parseFailureOutput = buildParseFailureOutput(run);
  const processSucceeded =
    !processResult.aborted && !processResult.spawnError && processResult.exitCode === 0;
  const plainTextInspection = plan.plainTextInspection && processSucceeded;
  const parseSucceeded = plainTextInspection || run.parseError === undefined;
  acknowledgeStreamAlreadyEnabled(run, processSucceeded);
  const envelopeSuccess = plainTextInspection ? true : run.envelope?.success !== false;
  run.succeeded = processSucceeded && parseSucceeded && envelopeSuccess;
  return {
    inspectionText: plainTextInspection ? processResult.stdout.trim() : undefined,
    parseFailureOutput,
    parseSucceeded,
    plainTextInspection,
    processSucceeded,
  };
}
