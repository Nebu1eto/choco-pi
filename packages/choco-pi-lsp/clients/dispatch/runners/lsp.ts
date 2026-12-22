import { logExtension } from "../../extension-log.ts";
import { getLspCapableKinds } from "../../language-policy.ts";
import { touchCoverageGap } from "../../lsp/diagnostic-binding.ts";
import { getLSPService } from "../../lsp/index.ts";
import { isProjectExecutionAllowed } from "../../project-trust.ts";
import { getStrategy } from "../../lsp/wait-policy/index.ts";
import { RUNTIME_CONFIG } from "../../runtime-config.ts";
import { PRIORITY } from "../priorities.ts";
import { resolveRunnerPathAsync } from "../runner-context.ts";
import type { Diagnostic, DispatchContext, RunnerDefinition, RunnerResult } from "../types.ts";
import { convertLspDiagnostics } from "../utils/lsp-diagnostics.ts";
import { demoteInferredProjectDiagnostics } from "../../lsp/inferred-project.ts";
import { enabledAuxiliaryLspServerIds, retagAuxiliaryDiagnosticsAsync } from "../auxiliary-lsp.ts";
import { readFileContentAsync } from "./utils.ts";
import { tryWarmAttachedCodeActions, tryWarmAttachedDiagnostics } from "../../warm-attach.ts";
import { contentHash, WARM_CODE_ACTION_LOOKUP_LIMIT } from "../../mcp/ipc.ts";
import { semanticFromDiagnostics } from "./utils/runner-result.ts";

const LSP_MAX_FILE_BYTES = RUNTIME_CONFIG.pipeline.lspMaxFileBytes;
const LSP_MAX_FILE_LINES = RUNTIME_CONFIG.pipeline.lspMaxFileLines;
const LSP_SPAWN_BUDGET_MS = RUNTIME_CONFIG.pipeline.lspSpawnBudgetMs;

const LSP_DIAGNOSTICS_WAIT_MS = 2500;
const MAX_CODE_ACTION_TITLES = 3;

function normalizeActionTitle(title: string): string {
  return title.replace(/\s+/g, " ").trim();
}

function buildCodeActionSuggestion(
  actions: import("../../lsp/client.ts").LSPCodeAction[],
): string | undefined {
  if (!actions.length) return undefined;
  const quickFixes = actions.filter((action) => action.kind?.startsWith("quickfix"));
  if (!quickFixes.length) return undefined;

  const titles = Array.from(
    new Set(
      quickFixes
        .map((action) => normalizeActionTitle(action.title))
        .filter((title) => title.length > 0),
    ),
  ).slice(0, MAX_CODE_ACTION_TITLES);

  if (!titles.length) return undefined;
  return `LSP quick fixes: ${titles.join("; ")}`;
}

type LSPDiagnostic = import("../../lsp/client.ts").LSPDiagnostic;
type LspService = ReturnType<typeof getLSPService>;

type LspTouchOutcome =
  | { kind: "failed"; reason: string }
  | { kind: "no-client" }
  | {
      kind: "touched";
      diags: LSPDiagnostic[];
      inconclusive: boolean;
      inconclusiveServerIds: readonly string[];
      unconfirmedServerIds: readonly string[];
      primaryUnavailable: boolean;
      usedWarmAttach: boolean;
    };

function skippedResult(): RunnerResult {
  return { status: "skipped", diagnostics: [], semantic: "none" };
}

function unansweredResult(unanswered: RunnerResult["unanswered"]): RunnerResult {
  return { ...skippedResult(), unanswered };
}

function inconclusiveResult(serverIds: readonly string[]): RunnerResult {
  const isSilenceNormal =
    serverIds.length > 0 &&
    serverIds.every((id) => id !== "typescript" && getStrategy(id).silentOnClean === true);
  return isSilenceNormal ? skippedResult() : unansweredResult("no-answer");
}

function exceedsLspFileLimits(content: string): boolean {
  const sizeBytes = Buffer.byteLength(content, "utf-8");
  const lineCount = content.split("\n").length;
  return sizeBytes > LSP_MAX_FILE_BYTES || lineCount > LSP_MAX_FILE_LINES;
}

async function touchForDiagnostics(
  ctx: DispatchContext,
  lspService: LspService,
  content: string,
): Promise<LspTouchOutcome> {
  const auxiliaryServerIds = enabledAuxiliaryLspServerIds((f) => ctx.pi.getFlag(f));
  try {
    const attached = await tryWarmAttachedDiagnostics(
      ctx.filePath,
      content,
      Math.max(LSP_SPAWN_BUDGET_MS, LSP_DIAGNOSTICS_WAIT_MS),
    );
    const usedWarmAttach = attached?.available === true;
    const touched = attached?.available
      ? {
          diags: attached.response.diagnostics,
          ...(attached.response.unconfirmedServerIds !== undefined && {
            unconfirmedServerIds: attached.response.unconfirmedServerIds,
          }),
        }
      : await lspService.touchFile(ctx.filePath, content, {
          diagnostics: "document",
          collectDiagnostics: true,
          clientScope: auxiliaryServerIds.length > 0 ? "with-auxiliary" : "primary",
          auxiliaryServerIds,
          maxClientWaitMs: LSP_SPAWN_BUDGET_MS,
          maxDiagnosticsWaitMs: LSP_DIAGNOSTICS_WAIT_MS,
          source: "dispatch-lsp-runner",
        });
    if (touched === undefined) return { kind: "no-client" };
    return {
      kind: "touched",
      diags: touched.diags,
      inconclusive: "inconclusive" in touched && touched.inconclusive === true,
      inconclusiveServerIds:
        "inconclusiveServerIds" in touched ? (touched.inconclusiveServerIds ?? []) : [],
      unconfirmedServerIds: touchCoverageGap(touched),
      primaryUnavailable: "primaryUnavailable" in touched && touched.primaryUnavailable === true,
      usedWarmAttach,
    };
  } catch (err) {
    return { kind: "failed", reason: err instanceof Error ? err.message : String(err) };
  }
}

const LOGGED_FAILURE_MARKERS = ["spawn", "exited", "connection", "JSON RPC"];

function serverFailureResult(diagnosticPath: string, failureReason: string): RunnerResult {
  if (LOGGED_FAILURE_MARKERS.some((marker) => failureReason.includes(marker))) {
    logExtension({
      subsystem: "lsp-runner",
      message: `LSP server failed for ${diagnosticPath}: ${failureReason}`,
      metadata: { filePath: diagnosticPath },
    });
  }
  return {
    status: "failed",
    failureKind: "server_error",
    failureMessage: failureReason.slice(0, 200),
    diagnostics: [
      {
        id: `lsp:server-error:0`,
        message: `LSP server failed: ${failureReason}`,
        filePath: diagnosticPath,
        line: 1,
        column: 1,
        severity: "error",
        semantic: "warning",
        tool: "lsp",
      },
    ],
    semantic: "warning",
  };
}

interface BlockingDiagnosticRef {
  d: LSPDiagnostic;
  idx: number;
}

async function warmAttachedFixSuggestions(
  ctx: DispatchContext,
  content: string,
  blockingDiagIndexes: BlockingDiagnosticRef[],
  fixSuggestionByIndex: Map<number, string>,
): Promise<void> {
  const ranges = blockingDiagIndexes.map(({ d }) => ({
    start: d.range.start,
    end: d.range.end ?? d.range.start,
  }));
  const result = await tryWarmAttachedCodeActions(
    ctx.filePath,
    contentHash(content),
    ranges,
    LSP_DIAGNOSTICS_WAIT_MS,
  );
  if (!result?.available) return;
  result.response.actions.forEach((actions, responseIndex) => {
    const diagnosticIndex = blockingDiagIndexes[responseIndex]?.idx;
    const suggestion = buildCodeActionSuggestion(actions);
    if (diagnosticIndex !== undefined && suggestion) {
      fixSuggestionByIndex.set(diagnosticIndex, suggestion);
    }
  });
}

async function liveFixSuggestions(
  ctx: DispatchContext,
  lspService: LspService,
  blockingDiagIndexes: BlockingDiagnosticRef[],
  fixSuggestionByIndex: Map<number, string>,
): Promise<void> {
  await Promise.all(
    blockingDiagIndexes.map(async ({ d, idx }) => {
      try {
        const start = d.range.start;
        const end = d.range.end ?? d.range.start;
        const actions = await lspService.codeAction(
          ctx.filePath,
          start.line,
          start.character,
          end.line,
          end.character,
        );
        const suggestion = buildCodeActionSuggestion(actions);
        if (suggestion) fixSuggestionByIndex.set(idx, suggestion);
      } catch {}
    }),
  );
}

async function collectFixSuggestions(
  ctx: DispatchContext,
  lspService: LspService,
  content: string,
  rawValidLspDiags: LSPDiagnostic[],
  usedWarmAttach: boolean,
): Promise<Map<number, string>> {
  const fixSuggestionByIndex = new Map<number, string>();
  const blockingDiagIndexes = rawValidLspDiags
    .map((d, idx) => ({ d, idx }))
    .filter(({ d }) => d.severity === 1)
    .slice(0, WARM_CODE_ACTION_LOOKUP_LIMIT);
  if (usedWarmAttach) {
    await warmAttachedFixSuggestions(ctx, content, blockingDiagIndexes, fixSuggestionByIndex);
  } else {
    await liveFixSuggestions(ctx, lspService, blockingDiagIndexes, fixSuggestionByIndex);
  }
  return fixSuggestionByIndex;
}

async function diagnosticsResult(
  ctx: DispatchContext,
  lspService: LspService,
  content: string,
  touched: Extract<LspTouchOutcome, { kind: "touched" }>,
): Promise<RunnerResult> {
  const diagnosticPath = await resolveRunnerPathAsync(ctx.cwd, ctx.filePath);
  const rawValidLspDiags = touched.diags.filter((d) => d.range?.start?.line !== undefined);
  const validLspDiags = touched.usedWarmAttach
    ? rawValidLspDiags
    : await demoteInferredProjectDiagnostics(rawValidLspDiags, {
        filePath: diagnosticPath,
        cwd: ctx.cwd,
        service: lspService,
      });
  const fixSuggestionByIndex = await collectFixSuggestions(
    ctx,
    lspService,
    content,
    rawValidLspDiags,
    touched.usedWarmAttach,
  );

  const diagnostics: Diagnostic[] = convertLspDiagnostics(validLspDiags, diagnosticPath, {
    fixSuggestionByIndex,
  });
  const keptDiagnostics = await retagAuxiliaryDiagnosticsAsync(
    diagnostics,
    validLspDiags,
    content,
    {
      cwd: ctx.cwd,
      fileRole: ctx.fileRole,
    },
  );

  const hasErrors = keptDiagnostics.some((d) => d.semantic === "blocking");
  return {
    status: hasErrors ? "failed" : "succeeded",
    failureKind: hasErrors ? "blocking_diagnostics" : undefined,
    diagnostics: keptDiagnostics,
    semantic: semanticFromDiagnostics(hasErrors, keptDiagnostics.length),
  };
}

function cleanTouchResult(unconfirmedServerIds: readonly string[]): RunnerResult {
  if (unconfirmedServerIds.length > 0) return skippedResult();
  return {
    status: "succeeded",
    diagnostics: [],
    semantic: "none",
    rawOutput: "no-diagnostics",
  };
}

const lspRunner: RunnerDefinition = {
  id: "lsp",
  appliesTo: getLspCapableKinds(),
  priority: PRIORITY.LSP_PRIMARY,
  enabledByDefault: true,

  async run(ctx: DispatchContext): Promise<RunnerResult> {
    if (ctx.pi.getFlag("no-lsp")) return skippedResult();

    const lspService = getLSPService();
    if (!lspService.supportsLSP(ctx.filePath)) {
      return isProjectExecutionAllowed() ? skippedResult() : unansweredResult("no-server");
    }

    const content = await readFileContentAsync(ctx.filePath);
    if (!content || exceedsLspFileLimits(content)) return skippedResult();

    const touched = await touchForDiagnostics(ctx, lspService, content);
    if (touched.kind === "failed") {
      const diagnosticPath = await resolveRunnerPathAsync(ctx.cwd, ctx.filePath);
      return serverFailureResult(diagnosticPath, touched.reason);
    }
    if (touched.kind === "no-client") return unansweredResult("no-server");
    if (touched.inconclusive) return inconclusiveResult(touched.inconclusiveServerIds);
    if (touched.diags.length === 0 && touched.primaryUnavailable) {
      return unansweredResult("no-server");
    }
    if (touched.diags.length === 0) return cleanTouchResult(touched.unconfirmedServerIds);
    return diagnosticsResult(ctx, lspService, content, touched);
  },
};

export default lspRunner;
