import { pathToFileURL } from "node:url";
import { emitBounded } from "../../bounded-telemetry.ts";
import { withTimeout } from "../../deadline-utils.ts";
import { raceToCompletion } from "../aggregation.ts";
import { FS_FAN_OUT_LIMIT, mapBounded } from "../../bounded-map.ts";
import { normalizeFilePathLexical, uriToPathAsync } from "../../path-utils.ts";
import { PULL_MIN_USABLE_BUDGET_MS, PULL_REQUEST_TIMEOUT_MS } from "./constants.ts";
import {
  bumpDiagnosticsVersion,
  claimPullRequestSequence,
  isNewestPullRequest,
  normalizeLspDiagnostics,
  pullDiagnosticSources,
  pullGenerationFor,
  pullSourceDiagnostics,
  pullSourceKey,
  storePullSourceDiagnostics,
} from "./diagnostics-store.ts";
import { isClientAlive } from "./process.ts";
import { isErrorDetails, type ErrorDetails } from "./schemas.ts";
import { safeSendRequest } from "./transport.ts";
import type { LSPClientState, LSPDiagnostic, LSPPullFailure } from "./types.ts";

type PullDiagnosticsOutcome =
  | { status: "found"; count: number }
  | { status: "clean" }
  | { status: "unavailable" };

type PullSourceOutcome =
  | { status: "found"; count: number; primaryCount: number }
  | { status: "clean" }
  | { status: "unavailable" };

const PULL_RACE_BACKSTOP_MARGIN_MS = 25;

export async function clientRequestPullDiagnostics(
  state: LSPClientState,
  filePath: string,
  budgetMs: number = PULL_REQUEST_TIMEOUT_MS,
): Promise<PullDiagnosticsOutcome> {
  if (!isClientAlive(state)) return { status: "unavailable" };
  const sources = pullDiagnosticSources(state);
  if (sources.length === 1) {
    return aggregatePullOutcomes(state, filePath, [
      await pullDiagnosticSource(state, filePath, budgetMs, undefined),
    ]);
  }

  const attempts = sources.map((identifier) =>
    pullDiagnosticSource(state, filePath, budgetMs, identifier),
  );
  const settled = await raceToCompletion(
    attempts,
    (results) => results.some((r) => r.status === "found" && r.primaryCount > 0),
    {
      timeoutMs:
        Math.max(1, Math.min(PULL_REQUEST_TIMEOUT_MS, budgetMs)) + PULL_RACE_BACKSTOP_MARGIN_MS,
    },
  );
  return aggregatePullOutcomes(state, filePath, settled);
}

function aggregatePullOutcomes(
  state: LSPClientState,
  filePath: string,
  outcomes: PullSourceOutcome[],
): PullDiagnosticsOutcome {
  const found = outcomes.filter((o) => o.status === "found");
  if (found.length > 0) {
    const normalizedPath = normalizeFilePathLexical(filePath);
    const unionCount = state.documentPullDiagnostics.get(normalizedPath)?.length ?? 0;
    return {
      status: "found",
      count: Math.max(unionCount, ...found.map((o) => o.count)),
    };
  }
  if (outcomes.some((o) => o.status === "unavailable")) {
    return { status: "unavailable" };
  }
  return outcomes.some((o) => o.status === "clean")
    ? { status: "clean" }
    : { status: "unavailable" };
}

interface RelatedDocumentReport {
  kind?: string;
  resultId?: string;
  items?: LSPDiagnostic[];
}

interface DocumentDiagnosticReport extends RelatedDocumentReport {
  relatedDocuments?: Record<string, RelatedDocumentReport>;
}

interface ResolvedRelatedReport {
  normalizedPath: string;
  related: RelatedDocumentReport;
}

async function resolveRelatedReports(
  relatedDocuments: Record<string, RelatedDocumentReport> | undefined,
): Promise<ResolvedRelatedReport[]> {
  if (!relatedDocuments) return [];
  return mapBounded(
    Object.entries(relatedDocuments),
    FS_FAN_OUT_LIMIT,
    async ([relatedUri, related]) => ({
      normalizedPath: normalizeFilePathLexical(await uriToPathAsync(relatedUri)),
      related,
    }),
  );
}

interface PullRequest {
  normalizedPath: string;
  identifier: string | undefined;
  sourceKey: string;
  previousResultId: string | undefined;
  generation: number;
  requestSequence: number;
  startedAt: number;
  timeoutMs: number;
  promise: Promise<DocumentDiagnosticReport | undefined>;
}

async function pullDiagnosticSource(
  state: LSPClientState,
  filePath: string,
  budgetMs: number,
  identifier: string | undefined,
): Promise<PullSourceOutcome> {
  if (!isClientAlive(state)) return { status: "unavailable" };
  const normalizedPath = normalizeFilePathLexical(filePath);
  if (budgetMs < PULL_MIN_USABLE_BUDGET_MS) {
    recordPullSkippedForBudget({
      server: state.serverId,
      scope: normalizedPath,
      subject: pullSourceKey(normalizedPath, identifier),
      identifier,
      budgetMs,
      label: "pull",
    });
    return { status: "unavailable" };
  }
  const request = sendPullRequest(state, filePath, normalizedPath, identifier, budgetMs);
  try {
    const report = await withTimeout(request.promise, request.timeoutMs);
    const relatedReports = await resolveRelatedReports(report?.relatedDocuments);
    return applyPullReport(state, request, report, relatedReports);
  } catch (err) {
    if (isPullTimeoutError(err, request.timeoutMs)) {
      recordPullTimeout({
        requestPromise: request.promise,
        scope: normalizedPath,
        identifier,
        subject: request.sourceKey,
        effectiveBudgetMs: request.timeoutMs,
        hadPreviousResultId: request.previousResultId !== undefined,
        requestStartedAt: request.startedAt,
        server: state.serverId,
      });
    }
    recordPullFailure(state, "textDocument/diagnostic", err);
    return { status: "unavailable" };
  }
}

function sendPullRequest(
  state: LSPClientState,
  filePath: string,
  normalizedPath: string,
  identifier: string | undefined,
  budgetMs: number,
): PullRequest {
  const uri = pathToFileURL(filePath).href;
  const sourceKey = pullSourceKey(normalizedPath, identifier);
  const previousResultId = state.pullResultIds.get(sourceKey);
  const generation = pullGenerationFor(state, normalizedPath);
  const requestSequence = claimPullRequestSequence(state, sourceKey);
  const startedAt = Date.now();
  const timeoutMs = Math.max(1, Math.min(PULL_REQUEST_TIMEOUT_MS, budgetMs));
  const promise = safeSendRequest<DocumentDiagnosticReport>(
    state.connection,
    "textDocument/diagnostic",
    {
      textDocument: { uri },
      ...(identifier !== undefined && { identifier }),
      ...(previousResultId !== undefined && { previousResultId }),
    },
  );
  return {
    normalizedPath,
    identifier,
    sourceKey,
    previousResultId,
    generation,
    requestSequence,
    startedAt,
    timeoutMs,
    promise,
  };
}

function applyPullReport(
  state: LSPClientState,
  request: PullRequest,
  report: DocumentDiagnosticReport | undefined,
  relatedReports: readonly ResolvedRelatedReport[],
): PullSourceOutcome {
  if (!report) {
    recordPullFailure(state, "textDocument/diagnostic", new Error("empty response"));
    return { status: "unavailable" };
  }
  const now = Date.now();
  const sentHash = state.documentContentHashes.get(request.normalizedPath)?.hash;
  if (isSupersededPull(state, request)) return { status: "unavailable" };
  const primaryCount = storePrimaryReport(state, request, report, now, sentHash);
  rememberPullResultId(state, request.sourceKey, report.resultId);
  const relatedCount = storeRelatedReports(state, request.identifier, relatedReports, now);
  const totalCount = primaryCount + relatedCount;
  state.diagnosticEmitter.emit("diagnostics", request.normalizedPath);
  if (totalCount === 0) return { status: "clean" };
  return { status: "found", count: totalCount, primaryCount };
}

function isSupersededPull(state: LSPClientState, request: PullRequest): boolean {
  return (
    pullGenerationFor(state, request.normalizedPath) !== request.generation ||
    !isNewestPullRequest(state, request.sourceKey, request.requestSequence)
  );
}

function storePrimaryReport(
  state: LSPClientState,
  request: PullRequest,
  report: DocumentDiagnosticReport,
  now: number,
  sentHash: string | undefined,
): number {
  const { normalizedPath, identifier } = request;
  if (report.kind === "unchanged") {
    const unchangedCount = pullSourceDiagnostics(state, normalizedPath, identifier).length;
    state.documentPullDiagnosticTimestamps.set(normalizedPath, now);
    return unchangedCount;
  }
  const primaryItems = normalizeLspDiagnostics(report.items ?? []);
  storePullSourceDiagnostics(state, normalizedPath, identifier, primaryItems);
  state.documentPullDiagnosticTimestamps.set(normalizedPath, now);
  bumpDiagnosticsVersion(state, normalizedPath);
  state.diagnosticBindings.set(normalizedPath, { contentHash: sentHash });
  return primaryItems.length;
}

function rememberPullResultId(
  state: LSPClientState,
  sourceKey: string,
  resultId: string | undefined,
): void {
  if (resultId !== undefined) {
    state.pullResultIds.set(sourceKey, resultId);
  } else {
    state.pullResultIds.delete(sourceKey);
  }
}

function storeRelatedReports(
  state: LSPClientState,
  identifier: string | undefined,
  relatedReports: readonly ResolvedRelatedReport[],
  now: number,
): number {
  let count = 0;
  for (const { normalizedPath, related } of relatedReports) {
    count += storeRelatedReport(state, identifier, normalizedPath, related, now);
  }
  return count;
}

function storeRelatedReport(
  state: LSPClientState,
  identifier: string | undefined,
  relatedNormalized: string,
  related: RelatedDocumentReport | undefined,
  now: number,
): number {
  let count: number;
  if (related?.kind === "unchanged") {
    count = pullSourceDiagnostics(state, relatedNormalized, identifier).length;
    state.documentPullDiagnosticTimestamps.set(relatedNormalized, now);
  } else {
    const relatedItems = normalizeLspDiagnostics(related?.items ?? []);
    storePullSourceDiagnostics(state, relatedNormalized, identifier, relatedItems);
    state.documentPullDiagnosticTimestamps.set(relatedNormalized, now);
    state.diagnosticBindings.delete(relatedNormalized);
    count = relatedItems.length;
  }
  if (related?.resultId !== undefined) {
    state.pullResultIds.set(pullSourceKey(relatedNormalized, identifier), related.resultId);
  }
  return count;
}

export function recordPullSkippedForBudget(args: {
  server: string;
  scope: string;
  subject: string;
  identifier: string | undefined;
  budgetMs: number;
  label: "pull" | "workspace pull";
}): void {
  emitBounded(
    "lsp_pull_skipped_budget_exhausted",
    `${args.server}::${args.subject}`,
    {
      type: "phase",
      filePath: args.scope,
      durationMs: 0,
      metadata: {
        identifier: args.identifier ?? "bare",
        remainingBudgetMs: args.budgetMs,
        server: args.server,
      },
    },
    {
      ledgerKind: "lsp-pull-skipped-budget-exhausted",
      reason: `${args.label} skipped on ${args.server}: budget already exhausted (${args.budgetMs}ms remaining)`,
    },
  );
}

export function recordPullTimeout(args: {
  requestPromise: Promise<unknown>;
  scope: string;
  identifier: string | undefined;
  subject: string;
  effectiveBudgetMs: number;
  hadPreviousResultId: boolean;
  requestStartedAt: number;
  server: string;
}): void {
  recordPullTimeoutTelemetry({
    scope: args.scope,
    identifier: args.identifier,
    effectiveBudgetMs: args.effectiveBudgetMs,
    hadPreviousResultId: args.hadPreviousResultId,
    elapsedMs: Date.now() - args.requestStartedAt,
    server: args.server,
  });
  armLateAnswerTelemetry({
    requestPromise: args.requestPromise,
    scope: args.scope,
    identifier: args.identifier,
    subject: args.subject,
    requestStartedAt: args.requestStartedAt,
    server: args.server,
  });
}

export function isPullTimeoutError(cause: unknown, timeoutMs: number): boolean {
  return cause instanceof Error && cause.message === `Timeout after ${timeoutMs}ms`;
}

function recordPullTimeoutTelemetry(args: {
  scope: string;
  identifier: string | undefined;
  effectiveBudgetMs: number;
  hadPreviousResultId: boolean;
  elapsedMs: number;
  server: string;
}): void {
  emitBounded(
    "lsp_pull_diagnostic_timeout",
    `${args.server}::${args.scope}::${args.identifier ?? "bare"}`,
    {
      type: "phase",
      filePath: args.scope,
      durationMs: args.elapsedMs,
      metadata: {
        identifier: args.identifier ?? "bare",
        effectiveBudgetMs: args.effectiveBudgetMs,
        hadPreviousResultId: args.hadPreviousResultId,
        server: args.server,
      },
    },
    {
      ledgerKind: "lsp-pull-diagnostic-timeout",
      reason: `pull timeout on ${args.server} after ${args.elapsedMs}ms (budget ${args.effectiveBudgetMs}ms)`,
    },
  );
}

function armLateAnswerTelemetry(args: {
  requestPromise: Promise<unknown>;
  scope: string;
  identifier: string | undefined;
  subject: string;
  requestStartedAt: number;
  server: string;
}): void {
  args.requestPromise.then(
    () => {
      try {
        const elapsedMs = Date.now() - args.requestStartedAt;
        emitBounded(
          "lsp_pull_late_answer_discarded",
          args.subject,
          {
            type: "phase",
            filePath: args.scope,
            durationMs: elapsedMs,
            metadata: { identifier: args.identifier ?? "bare" },
          },
          {
            ledgerKind: "lsp-pull-late-answer",
            reason: `late pull answer discarded after ${elapsedMs}ms`,
          },
        );
      } catch {}
    },
    (cause: unknown) => {
      try {
        const elapsedMs = Date.now() - args.requestStartedAt;
        const candidate: ErrorDetails = isErrorDetails(cause) ? cause : {};
        const code = candidate.code;
        emitBounded(
          "lsp_pull_late_rejection",
          `${args.server}::${args.subject}`,
          {
            type: "phase",
            filePath: args.scope,
            durationMs: elapsedMs,
            metadata: {
              identifier: args.identifier ?? "bare",
              server: args.server,
              ...(code !== undefined && { code }),
            },
          },
          {
            ledgerKind: "lsp-pull-late-rejection",
            reason: `late pull rejection ${elapsedMs}ms after timeout${code !== undefined ? ` (code ${code})` : ""}`,
          },
        );
      } catch {}
    },
  );
}

const PULL_FAILURE_HISTORY_LIMIT = 10;

export function recordPullFailure(
  state: LSPClientState,
  method: LSPPullFailure["method"],
  cause: unknown,
): void {
  const candidate: ErrorDetails = isErrorDetails(cause) ? cause : {};
  const message = candidate.message ?? "";
  const unsupportedMessage = /^(?:method not found|unknown method|unsupported method)(?::|$)/i;
  if (
    candidate.code === -32601 ||
    candidate.code === "-32601" ||
    unsupportedMessage.test(message.trim())
  )
    return;
  const failure: LSPPullFailure = {
    timestamp: Date.now(),
    method,
    message: candidate.message ?? String(cause),
  };
  if (candidate.code !== undefined) failure.code = candidate.code;
  state.pullFailureHistory.push(failure);
  if (state.pullFailureHistory.length > PULL_FAILURE_HISTORY_LIMIT) {
    state.pullFailureHistory.splice(
      0,
      state.pullFailureHistory.length - PULL_FAILURE_HISTORY_LIMIT,
    );
  }
}
