import { readFile } from "node:fs/promises";
import { withTimeout } from "../../deadline-utils.ts";
import { incrementDegradationCount } from "../../degradation-ledger.ts";
import { hashDiagnosticContent } from "../diagnostic-binding.ts";
import { normalizeFilePathLexical, uriToPathAsync } from "../../path-utils.ts";
import { getStrategy } from "../wait-policy/index.ts";
import {
  PULL_DIAGNOSTICS_RETRY_INTERVAL_MS,
  PULL_MIN_USABLE_BUDGET_MS,
  WORKSPACE_PULL_RESULT_CACHE_MAX,
  WORKSPACE_PULL_SCOPE,
} from "./constants.ts";
import {
  diagnosticsVersionForPath,
  getMergedDiagnosticsForPath,
  logTypeScriptPullSettle,
  normalizeLspDiagnostics,
} from "./diagnostics-store.ts";
import { isClientAlive } from "./process.ts";
import {
  clientRequestPullDiagnostics,
  isPullTimeoutError,
  recordPullFailure,
  recordPullSkippedForBudget,
  recordPullTimeout,
} from "./pull-diagnostics.ts";
import { safeSendRequest } from "./transport.ts";
import type { LSPClientState, LSPDiagnostic } from "./types.ts";

interface WorkspaceDiagnosticEntry {
  filePath: string;
  diagnostics: LSPDiagnostic[];
  contentHash?: string;
}

interface WorkspaceReportItem {
  uri?: string;
  kind?: string;
  resultId?: string;
  items?: LSPDiagnostic[];
}

interface WorkspaceDiagnosticReport {
  items?: WorkspaceReportItem[];
}

interface WorkspaceItemTarget {
  uri: string;
  filePath: string;
  normalizedPath: string;
}

interface PullWaitOptions {
  minVersion?: number;
  pullOnly?: boolean;
  pullSettleSource?: "pull" | "pull-warmup";
}

export async function clientRequestWorkspaceDiagnostics(
  state: LSPClientState,
  budgetMs: number,
): Promise<WorkspaceDiagnosticEntry[] | undefined> {
  if (!isClientAlive(state)) return undefined;
  if (!state.workspaceDiagnosticsSupport.workspaceDiagnostics) return undefined;
  const previousResultIds = cachedWorkspaceResultIds(state);
  if (budgetMs < PULL_MIN_USABLE_BUDGET_MS) {
    recordPullSkippedForBudget({
      server: state.serverId,
      scope: WORKSPACE_PULL_SCOPE,
      subject: WORKSPACE_PULL_SCOPE,
      identifier: undefined,
      budgetMs,
      label: "workspace pull",
    });
    return undefined;
  }
  const startedAt = Date.now();
  const timeoutMs = Math.max(1, budgetMs);
  const requestPromise = safeSendRequest<WorkspaceDiagnosticReport>(
    state.connection,
    "workspace/diagnostic",
    { previousResultIds },
  );
  try {
    const report = await withTimeout(requestPromise, timeoutMs);
    if (!report || !Array.isArray(report.items)) return undefined;
    const fallbackPullDeadline = Date.now() + Math.max(1, budgetMs);
    return await collectWorkspaceItems(state, report.items, fallbackPullDeadline);
  } catch (err) {
    if (isPullTimeoutError(err, timeoutMs)) {
      recordPullTimeout({
        requestPromise,
        scope: WORKSPACE_PULL_SCOPE,
        identifier: undefined,
        subject: WORKSPACE_PULL_SCOPE,
        effectiveBudgetMs: timeoutMs,
        hadPreviousResultId: previousResultIds.length > 0,
        requestStartedAt: startedAt,
        server: state.serverId,
      });
    }
    recordPullFailure(state, "workspace/diagnostic", err);
    return undefined;
  }
}

function cachedWorkspaceResultIds(state: LSPClientState): Array<{ uri: string; value: string }> {
  return Array.from(state.workspacePullResultCache.values()).map((entry) => ({
    uri: entry.uri,
    value: entry.resultId,
  }));
}

async function collectWorkspaceItems(
  state: LSPClientState,
  items: WorkspaceReportItem[],
  fallbackPullDeadline: number,
): Promise<WorkspaceDiagnosticEntry[]> {
  const entries: WorkspaceDiagnosticEntry[] = [];
  for (const item of items) {
    if (!item?.uri) continue;
    const target = await workspaceItemTarget(item.uri);
    if (item.kind !== "unchanged") {
      entries.push(await storeFullWorkspaceItem(state, item, target));
      continue;
    }
    const replayed = replayCachedWorkspaceItem(state, item, target);
    const entry =
      replayed ?? (await pullUncachedWorkspaceItem(state, target, fallbackPullDeadline));
    if (entry) entries.push(entry);
  }
  return entries;
}

async function workspaceItemTarget(uri: string): Promise<WorkspaceItemTarget> {
  const filePath = await uriToPathAsync(uri);
  return { uri, filePath, normalizedPath: normalizeFilePathLexical(filePath) };
}

function replayCachedWorkspaceItem(
  state: LSPClientState,
  item: WorkspaceReportItem,
  target: WorkspaceItemTarget,
): WorkspaceDiagnosticEntry | undefined {
  const prior = state.workspacePullResultCache.get(target.normalizedPath);
  if (!prior) return undefined;
  if (item.resultId !== undefined) {
    state.workspacePullResultCache.set(target.normalizedPath, {
      ...prior,
      resultId: item.resultId,
    });
  }
  return {
    filePath: target.filePath,
    diagnostics: prior.diagnostics,
    contentHash: prior.contentHash,
  };
}

async function pullUncachedWorkspaceItem(
  state: LSPClientState,
  target: WorkspaceItemTarget,
  fallbackPullDeadline: number,
): Promise<WorkspaceDiagnosticEntry | undefined> {
  const remainingMs = fallbackPullDeadline - Date.now();
  if (remainingMs <= 0) {
    recordUnconfirmedWorkspacePull(
      state,
      "unchanged report with no workspacePullResultCache basis; the shared fallback-pull deadline was already exhausted by earlier files this sweep",
    );
    return undefined;
  }
  const outcome = await clientRequestPullDiagnostics(state, target.filePath, remainingMs);
  if (outcome.status === "found") {
    return {
      filePath: target.filePath,
      diagnostics: state.documentPullDiagnostics.get(target.normalizedPath) ?? [],
      contentHash: state.diagnosticBindings.get(target.normalizedPath)?.contentHash,
    };
  }
  if (outcome.status === "unavailable") {
    recordUnconfirmedWorkspacePull(
      state,
      "unchanged report with no workspacePullResultCache basis, and the per-file fallback pull was unavailable",
    );
  }
  return undefined;
}

function recordUnconfirmedWorkspacePull(state: LSPClientState, reason: string): void {
  incrementDegradationCount({ kind: "lsp-pull-unconfirmed", subject: state.serverId, reason });
}

async function storeFullWorkspaceItem(
  state: LSPClientState,
  item: WorkspaceReportItem,
  target: WorkspaceItemTarget,
): Promise<WorkspaceDiagnosticEntry> {
  const diagnostics = normalizeLspDiagnostics(item.items ?? []);
  const contentHash = await hashFileContent(target.filePath);
  if (item.resultId !== undefined) {
    if (state.workspacePullResultCache.size >= WORKSPACE_PULL_RESULT_CACHE_MAX) {
      state.workspacePullResultCache.clear();
    }
    state.workspacePullResultCache.set(target.normalizedPath, {
      uri: target.uri,
      resultId: item.resultId,
      diagnostics,
      contentHash,
    });
  } else {
    state.workspacePullResultCache.delete(target.normalizedPath);
  }
  return { filePath: target.filePath, diagnostics, contentHash };
}

async function hashFileContent(filePath: string): Promise<string | undefined> {
  try {
    return hashDiagnosticContent(await readFile(filePath, "utf-8"));
  } catch {
    return undefined;
  }
}

export async function clientWaitForDiagnostics(
  state: LSPClientState,
  filePath: string,
  timeoutMs: number,
  options: PullWaitOptions = {},
): Promise<void> {
  const normalizedPath = normalizeFilePathLexical(filePath);
  const { minVersion } = options;
  if (state.workspaceDiagnosticsSupport.mode === "pull") {
    const settled = await settleThroughPull(
      state,
      filePath,
      timeoutMs,
      options.pullSettleSource ?? "pull",
    );
    if (settled || options.pullOnly) return;
  }
  if (
    hasFreshDiagnostics(state, normalizedPath, minVersion) &&
    !isDiagnosticVersionStale(state, normalizedPath) &&
    getMergedDiagnosticsForPath(state, normalizedPath).length > 0
  ) {
    return;
  }
  return waitForPushedDiagnostics(state, normalizedPath, timeoutMs, minVersion);
}

function hasFreshDiagnostics(
  state: LSPClientState,
  normalizedPath: string,
  minVersion: number | undefined,
): boolean {
  return minVersion === undefined || diagnosticsVersionForPath(state, normalizedPath) > minVersion;
}

function isDiagnosticVersionStale(state: LSPClientState, normalizedPath: string): boolean {
  const cachedVersion = state.diagnosticDocVersions?.get(normalizedPath);
  if (cachedVersion === undefined) return false;
  const currentVersion = state.documentVersions?.get(normalizedPath);
  return currentVersion !== undefined && cachedVersion < currentVersion;
}

async function settleThroughPull(
  state: LSPClientState,
  filePath: string,
  timeoutMs: number,
  settleSource: "pull" | "pull-warmup",
): Promise<boolean> {
  const startedAt = Date.now();
  const settled = await pullUntilSettled(state, filePath, timeoutMs);
  if (settled) {
    logTypeScriptPullSettle(
      state,
      normalizeFilePathLexical(filePath),
      Date.now() - startedAt,
      settleSource,
    );
  }
  return settled;
}

async function pullUntilSettled(
  state: LSPClientState,
  filePath: string,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  let outcome = await clientRequestPullDiagnostics(state, filePath, timeoutMs);
  const retryWindowEndsAt = Date.now() + pullRetryWindowMs(state, timeoutMs);
  while (
    outcome.status === "unavailable" &&
    Date.now() < retryWindowEndsAt &&
    canRetryPullBefore(state, deadline)
  ) {
    await new Promise((resolve) => setTimeout(resolve, PULL_DIAGNOSTICS_RETRY_INTERVAL_MS));
    outcome = await clientRequestPullDiagnostics(state, filePath, deadline - Date.now());
  }
  return outcome.status !== "unavailable";
}

function pullRetryWindowMs(state: LSPClientState, timeoutMs: number): number {
  const { pullRetryBudgetMs } = getStrategy(state.serverId, state.launchVariant);
  return pullRetryBudgetMs > 0 ? Math.min(timeoutMs, pullRetryBudgetMs) : 0;
}

function canRetryPullBefore(state: LSPClientState, deadline: number): boolean {
  const budgetAfterDelayMs = deadline - Date.now() - PULL_DIAGNOSTICS_RETRY_INTERVAL_MS;
  return isClientAlive(state) && budgetAfterDelayMs >= PULL_MIN_USABLE_BUDGET_MS;
}

function waitForPushedDiagnostics(
  state: LSPClientState,
  normalizedPath: string,
  timeoutMs: number,
  minVersion: number | undefined,
): Promise<void> {
  return new Promise<void>((resolve) => {
    let debounceTimer: ReturnType<typeof setTimeout> | undefined;

    const onDiagnostics = (fp: string) => {
      if (normalizeFilePathLexical(fp) !== normalizedPath) return;
      if (!hasFreshDiagnostics(state, normalizedPath, minVersion)) return;
      if (isDiagnosticVersionStale(state, normalizedPath)) return;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(
        () => {
          state.diagnosticEmitter.off("diagnostics", onDiagnostics);
          clearTimeout(timeout);
          resolve();
        },
        remainingPushDebounceMs(state, normalizedPath),
      );
    };

    state.diagnosticEmitter.on("diagnostics", onDiagnostics);

    const timeout = setTimeout(() => {
      if (debounceTimer) clearTimeout(debounceTimer);
      state.diagnosticEmitter.off("diagnostics", onDiagnostics);
      resolve();
    }, timeoutMs);
  });
}

function remainingPushDebounceMs(state: LSPClientState, normalizedPath: string): number {
  const strategy = getStrategy(state.serverId, state.launchVariant);
  const hit = state.pushDiagnosticTimestamps.get(normalizedPath);
  const timeSincePush = hit ? Date.now() - hit : Infinity;
  return Math.max(0, strategy.debounceMs - timeSincePush);
}
