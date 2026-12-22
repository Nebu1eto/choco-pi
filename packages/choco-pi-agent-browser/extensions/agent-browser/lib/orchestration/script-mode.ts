import { open } from "node:fs/promises";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
  AGENT_BROWSER_SCRIPT_FINAL_OUTPUT_MAX_BYTES,
  AGENT_BROWSER_SCRIPT_IPC_MESSAGE_MAX_BYTES,
  AGENT_BROWSER_SCRIPT_SPILL_MAX_BYTES,
  createAgentBrowserScriptCloseArgs,
  isAgentBrowserScriptSessionName,
  type AgentBrowserScriptBrowserEnvelope,
  type AgentBrowserScriptRunResult,
  toScriptBrowserEnvelopeView,
  validateAgentBrowserScriptBrowserParams,
} from "../input-modes/script.ts";
import {
  hasRuntimeType,
  isRecord,
  isRuntimeArray,
  type RuntimeRecord,
  type RuntimeValue,
} from "../parsing.ts";
import { parseCommandInfo, redactSensitiveText } from "../runtime.ts";
import type {
  AgentBrowserNextAction,
  ArtifactVerificationEntry,
  ArtifactVerificationSummary,
  SessionArtifactManifestEntry,
} from "../results/contracts.ts";
import { isSessionArtifactManifest } from "../results/artifact-manifest.ts";
import { redactPresentationData } from "../results/presentation/diagnostics.ts";
import {
  formatAgentBrowserDiagnosticText,
  parseAgentBrowserDiagnostic,
} from "../results/presentation/errors.ts";
import { classifyAgentBrowserDiagnostic } from "../results/categories.ts";
import { formatAsStringConversion, truncateText } from "../results/text.ts";
import { getSecureTempSessionId } from "../temp.ts";
import type { AgentBrowserToolResult } from "./browser-run/index.ts";

const SCRIPT_SESSION_ENTRY_TYPE = "agent-browser-script-session";
const SCRIPT_BROWSER_SUMMARY_MAX_CHARS = 1_024;
const SCRIPT_BROWSER_TEXT_MAX_CHARS = 8_192;
type ScriptSessionCleanupState = "active" | "closed" | "failed";
type ScriptPayload = AgentBrowserScriptBrowserEnvelope["data"];
type ScriptResultValue = AgentBrowserToolResult["details"];

function isWrapperNextAction<Value>(value: Value): value is Value & AgentBrowserNextAction {
  return (
    isRecord(value) &&
    hasRuntimeType(value.id, "string") &&
    hasRuntimeType(value.reason, "string") &&
    value.tool === "agent_browser"
  );
}

const ARTIFACT_VERIFICATION_KINDS = new Set([
  "download",
  "file",
  "har",
  "image",
  "pdf",
  "profile",
  "spill",
  "trace",
  "video",
]);
const ARTIFACT_VERIFICATION_STATES = new Set(["missing", "pending", "unverified", "verified"]);

function isArtifactVerificationEntry<Value>(
  value: Value,
): value is Value & ArtifactVerificationEntry {
  return (
    isRecord(value) &&
    hasRuntimeType(value.path, "string") &&
    hasRuntimeType(value.kind, "string") &&
    ARTIFACT_VERIFICATION_KINDS.has(value.kind) &&
    hasRuntimeType(value.state, "string") &&
    ARTIFACT_VERIFICATION_STATES.has(value.state)
  );
}

type ScriptFailureCategory = NonNullable<AgentBrowserScriptBrowserEnvelope["failureCategory"]>;
type ScriptSuccessCategory = NonNullable<AgentBrowserScriptBrowserEnvelope["successCategory"]>;

const SCRIPT_FAILURE_CATEGORIES = new Set<RuntimeValue>([
  "aborted",
  "artifact-missing",
  "cleanup-failed",
  "confirmation-required",
  "download-not-verified",
  "missing-binary",
  "parse-failure",
  "policy-blocked",
  "qa-failure",
  "script-error",
  "selector-not-found",
  "selector-unsupported",
  "stale-ref",
  "tab-drift",
  "tab-gone",
  "timeout",
  "upstream-error",
  "validation-error",
] satisfies ScriptFailureCategory[]);

const SCRIPT_SUCCESS_CATEGORIES = new Set<RuntimeValue>([
  "artifact-pending",
  "artifact-saved",
  "artifact-unverified",
  "completed",
  "inspection",
] satisfies ScriptSuccessCategory[]);

function isFailureCategory(value: RuntimeValue): value is ScriptFailureCategory {
  return SCRIPT_FAILURE_CATEGORIES.has(value);
}

function isSuccessCategory(value: RuntimeValue): value is ScriptSuccessCategory {
  return SCRIPT_SUCCESS_CATEGORIES.has(value);
}

interface NormalizedScriptNextActionParams {
  args: string[];
  stdin?: string;
}

interface ScriptSessionDetails {
  cleanup: "closed" | "failed";
  closeCommandArgs: string[];
  error?: string;
  launchAttempted: true;
  sessionName: string;
}

export interface ScriptSessionLease {
  cleanup: ScriptSessionCleanupState;
  closeCommandArgs: string[];
  launchAttempted: true;
  ownerSessionId: string | undefined;
  sessionName: string;
}

export function getScriptSessionLeasesFromBranch(
  branch: unknown[],
): Map<string, ScriptSessionLease> {
  const leases = new Map<string, ScriptSessionLease>();
  for (const entry of branch) {
    if (
      !isRecord(entry) ||
      entry.type !== "custom" ||
      entry.customType !== SCRIPT_SESSION_ENTRY_TYPE ||
      !isRecord(entry.data)
    )
      continue;
    const { cleanup, closeCommandArgs, launchAttempted, ownerSessionId, sessionName } = entry.data;
    if (!isAgentBrowserScriptSessionName(sessionName)) continue;
    const expectedCloseCommandArgs = createAgentBrowserScriptCloseArgs(sessionName);
    if (
      (cleanup !== "active" && cleanup !== "closed" && cleanup !== "failed") ||
      launchAttempted !== true ||
      !Array.isArray(closeCommandArgs) ||
      closeCommandArgs.length !== expectedCloseCommandArgs.length ||
      !closeCommandArgs.every((token, index) => token === expectedCloseCommandArgs[index])
    )
      continue;
    leases.set(sessionName, {
      cleanup,
      closeCommandArgs: expectedCloseCommandArgs,
      launchAttempted: true,
      ownerSessionId: hasRuntimeType(ownerSessionId, "string") ? ownerSessionId : undefined,
      sessionName,
    });
  }
  return leases;
}

export function appendScriptSessionLease(
  pi: ExtensionAPI,
  sessionName: string,
  cleanup: ScriptSessionCleanupState,
): void {
  pi.appendEntry(SCRIPT_SESSION_ENTRY_TYPE, {
    cleanup,
    closeCommandArgs: createAgentBrowserScriptCloseArgs(sessionName),
    launchAttempted: true,
    ownerSessionId: getSecureTempSessionId(),
    sessionName,
  });
}

type ScriptResultDetails = RuntimeRecord<RuntimeValue>;
type ScriptFileHandle = Awaited<ReturnType<typeof open>>;
function isRetainedScriptSpillEntry(entry: SessionArtifactManifestEntry, path: string): boolean {
  return (
    entry.kind === "spill" &&
    (entry.path === path || entry.absolutePath === path) &&
    (entry.storageScope === "persistent-session" || entry.storageScope === "process-temp") &&
    (entry.retentionState === "live" || entry.retentionState === "ephemeral")
  );
}

function getVerifiedScriptSpillPath(details: ScriptResultDetails | undefined): string | undefined {
  const path = hasRuntimeType(details?.fullOutputPath, "string")
    ? details.fullOutputPath
    : undefined;
  if (!path || !isSessionArtifactManifest(details?.artifactManifest)) return undefined;
  return details.artifactManifest.entries.some((entry) => isRetainedScriptSpillEntry(entry, path))
    ? path
    : undefined;
}

async function readFileHandleText(handle: ScriptFileHandle, size: number): Promise<string> {
  const buffer = Buffer.alloc(size);
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return buffer.subarray(0, offset).toString("utf8");
}

async function readBoundedScriptSpillText(path: string): Promise<string | undefined> {
  let handle: ScriptFileHandle | undefined;
  try {
    handle = await open(path, "r");
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size < 0 || stats.size > AGENT_BROWSER_SCRIPT_SPILL_MAX_BYTES)
      return undefined;
    return await readFileHandleText(handle, stats.size);
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function parseScriptPayload(text: string): ScriptPayload {
  try {
    const payload: ScriptPayload = JSON.parse(text);
    return payload;
  } catch {
    return undefined;
  }
}

async function readVerifiedScriptSpill(result: AgentBrowserToolResult): Promise<ScriptPayload> {
  const path = getVerifiedScriptSpillPath(isRecord(result.details) ? result.details : undefined);
  if (!path) return undefined;
  const text = await readBoundedScriptSpillText(path);
  return text === undefined ? undefined : parseScriptPayload(text);
}

function getToolResultText(result: AgentBrowserToolResult): string {
  return result.content
    .filter((item): item is { text: string; type: "text" } => item.type === "text")
    .map((item) => item.text)
    .join("\n\n");
}

function stripOwnedScriptSessionArgs(args: string[], sessionName: string | undefined): string[] {
  if (!isAgentBrowserScriptSessionName(sessionName)) return args;
  if (
    args[0] === "--namespace" &&
    args[1] === "" &&
    args[2] === "--session" &&
    args[3] === sessionName
  )
    return args.slice(4);
  return args[0] === "--session" && args[1] === sessionName ? args.slice(2) : args;
}

function getScriptCompatibleNextActions(
  value: ScriptResultValue,
  sessionName: string | undefined,
): AgentBrowserNextAction[] | undefined {
  if (!isRuntimeArray(value)) return undefined;
  const actions = value.flatMap((action): AgentBrowserNextAction[] => {
    if (!isWrapperNextAction(action)) return [];
    if (!isRecord(action.params)) {
      if (!hasRuntimeType(action.artifactPath, "string")) return [];
      return [action];
    }
    if (Object.keys(action.params).some((key) => key !== "args" && key !== "stdin")) return [];
    if (
      !isRuntimeArray(action.params.args) ||
      !action.params.args.every((token): token is string => hasRuntimeType(token, "string"))
    )
      return [];
    if (action.params.stdin !== undefined && !hasRuntimeType(action.params.stdin, "string"))
      return [];
    const normalizedParams: NormalizedScriptNextActionParams = {
      args: stripOwnedScriptSessionArgs(action.params.args, sessionName),
    };
    if (hasRuntimeType(action.params.stdin, "string")) normalizedParams.stdin = action.params.stdin;
    if (!validateAgentBrowserScriptBrowserParams(normalizedParams).params) return [];
    const wrapperAction: AgentBrowserNextAction = action;
    return [{ ...wrapperAction, params: normalizedParams }];
  });
  return actions.length > 0 ? actions : undefined;
}

function scriptBrowserEnvelopeFitsIpc(envelope: AgentBrowserScriptBrowserEnvelope): boolean {
  try {
    return (
      Buffer.byteLength(
        JSON.stringify({
          envelope: toScriptBrowserEnvelopeView(envelope),
          id: Number.MAX_SAFE_INTEGER,
          type: "response",
        }),
        "utf8",
      ) +
        1 <=
      AGENT_BROWSER_SCRIPT_IPC_MESSAGE_MAX_BYTES
    );
  } catch {
    return false;
  }
}

function buildOversizedScriptBrowserEnvelope(): AgentBrowserScriptBrowserEnvelope {
  const text =
    "Browser result exceeds the script IPC response limit; narrow the inner browser call output.";
  return {
    data: null,
    details: { failureCategory: "upstream-error", resultCategory: "failure" },
    diagnostic: classifyAgentBrowserDiagnostic({
      command: "script",
      errorText: text,
      failureCategory: "upstream-error",
    }),
    error: text,
    failureCategory: "upstream-error",
    ok: false,
    resultCategory: "failure",
    summary: text,
    text,
  };
}

type ScriptResultCategory = AgentBrowserScriptBrowserEnvelope["resultCategory"];
type ScriptCommandInfo = ReturnType<typeof parseCommandInfo>;

interface ScriptEnvelopeClassification {
  diagnostic?: ReturnType<typeof parseAgentBrowserDiagnostic>;
  failureCategory?: ScriptFailureCategory;
  successCategory?: ScriptSuccessCategory;
}

function getScriptResultCategory(
  result: AgentBrowserToolResult,
  details: ScriptResultDetails | undefined,
): ScriptResultCategory {
  return details?.resultCategory === "failure" || result.isError === true ? "failure" : "success";
}

function buildScriptBrowserSummary(details: ScriptResultDetails | undefined, text: string): string {
  const summary = hasRuntimeType(details?.summary, "string")
    ? details.summary
    : text.split("\n", 1)[0] || "Browser call completed.";
  return truncateText(redactSensitiveText(summary), SCRIPT_BROWSER_SUMMARY_MAX_CHARS);
}

function getRedactedScriptNextActions(
  commandInfo: ScriptCommandInfo,
  details: ScriptResultDetails | undefined,
  scriptSessionName: string | undefined,
): AgentBrowserNextAction[] | undefined {
  const compatibleNextActions = getScriptCompatibleNextActions(
    details?.nextActions,
    scriptSessionName,
  );
  return getScriptCompatibleNextActions(
    redactPresentationData(commandInfo, compatibleNextActions),
    undefined,
  );
}

function classifyScriptEnvelope(
  details: ScriptResultDetails | undefined,
  resultCategory: ScriptResultCategory,
): ScriptEnvelopeClassification {
  if (resultCategory === "failure")
    return {
      diagnostic: parseAgentBrowserDiagnostic(details?.diagnostic),
      failureCategory: isFailureCategory(details?.failureCategory)
        ? details.failureCategory
        : undefined,
    };
  return {
    successCategory: isSuccessCategory(details?.successCategory)
      ? details.successCategory
      : undefined,
  };
}

function buildScriptEnvelopeDetails(
  commandInfo: ScriptCommandInfo,
  details: ScriptResultDetails | undefined,
  resultCategory: ScriptResultCategory,
  classification: ScriptEnvelopeClassification,
): NonNullable<AgentBrowserScriptBrowserEnvelope["details"]> {
  const envelopeDetails = redactPresentationData(commandInfo, {
    artifactVerification: details?.artifactVerification,
    artifacts: details?.artifacts,
    diagnostic: classification.diagnostic,
    failureCategory: classification.failureCategory,
    pageChangeSummary: details?.pageChangeSummary,
    resultCategory,
    successCategory: classification.successCategory,
  });
  return isRecord(envelopeDetails) ? envelopeDetails : { resultCategory };
}

export async function buildScriptBrowserEnvelope(
  result: AgentBrowserToolResult,
  args: string[],
  scriptSessionName?: string,
): Promise<AgentBrowserScriptBrowserEnvelope> {
  const details = isRecord(result.details) ? result.details : undefined;
  const fullData = await readVerifiedScriptSpill(result);
  const commandInfo = parseCommandInfo(args);
  const resultCategory = getScriptResultCategory(result, details);
  const text = truncateText(
    redactSensitiveText(getToolResultText(result)),
    SCRIPT_BROWSER_TEXT_MAX_CHARS,
  );
  const summary = buildScriptBrowserSummary(details, text);
  const classification = classifyScriptEnvelope(details, resultCategory);
  const envelope: AgentBrowserScriptBrowserEnvelope = {
    data: redactPresentationData(commandInfo, fullData ?? details?.data ?? null),
    details: buildScriptEnvelopeDetails(commandInfo, details, resultCategory, classification),
    diagnostic: classification.diagnostic,
    error: resultCategory === "failure" ? summary : undefined,
    failureCategory: classification.failureCategory,
    nextActions: getRedactedScriptNextActions(commandInfo, details, scriptSessionName),
    ok: resultCategory === "success",
    resultCategory,
    successCategory: classification.successCategory,
    summary,
    text,
  };
  return scriptBrowserEnvelopeFitsIpc(envelope) ? envelope : buildOversizedScriptBrowserEnvelope();
}

function collectUniqueArtifacts(
  results: AgentBrowserToolResult[],
): RuntimeRecord<RuntimeValue>[] | undefined {
  const records = results.flatMap((result) => {
    const details = isRecord(result.details) ? result.details : undefined;
    return isRuntimeArray(details?.artifacts) ? details.artifacts.filter(isRecord) : [];
  });
  const unique = new Map(
    records.map((record) => [
      formatAsStringConversion(record.absolutePath ?? record.path ?? JSON.stringify(record)),
      record,
    ]),
  );
  return unique.size > 0 ? [...unique.values()] : undefined;
}

function collectScriptArtifactVerification(
  results: AgentBrowserToolResult[],
): ArtifactVerificationSummary | undefined {
  const entries = results.flatMap((result) => {
    const details = isRecord(result.details) ? result.details : undefined;
    const verification = isRecord(details?.artifactVerification)
      ? details.artifactVerification
      : undefined;
    return isRuntimeArray(verification?.artifacts)
      ? verification.artifacts.filter(isArtifactVerificationEntry)
      : [];
  });
  const unique = [
    ...new Map(entries.map((entry) => [entry.absolutePath ?? entry.path, entry])).values(),
  ];
  if (unique.length === 0) return undefined;
  const count = (state: string) => unique.filter((entry) => entry.state === state).length;
  return {
    artifacts: unique,
    missingCount: count("missing"),
    pendingCount: count("pending"),
    unverifiedCount: count("unverified"),
    verified: unique.every((entry) => entry.state === "verified"),
    verifiedCount: count("verified"),
  };
}

function getLatestScriptResultDetail(
  results: AgentBrowserToolResult[],
  key: string,
): AgentBrowserToolResult["details"] {
  for (let index = results.length - 1; index >= 0; index -= 1) {
    const rawDetails = results[index]?.details;
    const details = isRecord(rawDetails) ? rawDetails : undefined;
    if (details?.[key] !== undefined) return details[key];
  }
  return undefined;
}

function buildScriptCloseNextAction(sessionName: string): AgentBrowserNextAction {
  return {
    id: "close-script-session-after-cleanup-failure",
    params: { args: createAgentBrowserScriptCloseArgs(sessionName) },
    reason:
      "Retry closing the isolated wrapper-owned script session after automatic cleanup failed.",
    safety:
      "Use these exact args; do not add profile, state, restore, namespace, or connection flags.",
    tool: "agent_browser",
  };
}

interface ScriptToolResultOptions {
  cleanupError?: string;
  innerResults: AgentBrowserToolResult[];
  run: AgentBrowserScriptRunResult;
  sessionName?: string;
}

interface RenderedScriptOutput {
  data: AgentBrowserScriptRunResult["data"];
  outputError?: string;
  serializedData?: string;
}

type ScriptStep = AgentBrowserScriptRunResult["steps"][number];

interface ScriptOutcomeFacts {
  failedCallCount: number;
  outputError?: string;
  rejectedFailureCategory?: ScriptStep["failureCategory"];
}

const UNRENDERABLE_SCRIPT_OUTPUT: RenderedScriptOutput = {
  data: undefined,
  outputError: "Final script output could not be safely rendered as bounded JSON.",
  serializedData: undefined,
};

function renderScriptOutput(runData: AgentBrowserScriptRunResult["data"]): RenderedScriptOutput {
  try {
    const data = redactPresentationData({ command: "script" }, runData);
    if (data === undefined) return { data, serializedData: undefined };
    const serializedData: string | undefined = JSON.stringify(data);
    if (
      serializedData === undefined ||
      Buffer.byteLength(serializedData, "utf8") > AGENT_BROWSER_SCRIPT_FINAL_OUTPUT_MAX_BYTES
    )
      return UNRENDERABLE_SCRIPT_OUTPUT;
    return { data, serializedData };
  } catch {
    return UNRENDERABLE_SCRIPT_OUTPUT;
  }
}

function getRejectedScriptFailureCategory(
  run: AgentBrowserScriptRunResult,
  steps: ScriptStep[],
): ScriptStep["failureCategory"] {
  const policyBlockedStep = steps.find((step) => step.failureCategory === "policy-blocked");
  if (policyBlockedStep) return policyBlockedStep.failureCategory;
  return run.rejectedCallCount > 0 ? "validation-error" : undefined;
}

function resolveScriptFailureCategory(
  options: ScriptToolResultOptions,
  outputError: string | undefined,
  rejectedFailureCategory: ScriptStep["failureCategory"],
) {
  if (options.cleanupError) return "cleanup-failed";
  if (outputError) return "validation-error";
  return options.run.failureCategory ?? rejectedFailureCategory;
}

function buildScriptDiagnostic(
  options: ScriptToolResultOptions,
  outputError: string | undefined,
  failureCategory: ReturnType<typeof resolveScriptFailureCategory>,
) {
  return classifyAgentBrowserDiagnostic({
    command: "script",
    errorText: options.cleanupError ?? outputError ?? options.run.error,
    failureCategory: failureCategory ?? "script-error",
    timedOut: options.run.timedOut,
  });
}

function countBrowserCalls(count: number): string {
  return `${count} browser call${count === 1 ? "" : "s"}`;
}

function describeScriptOutcome(
  options: ScriptToolResultOptions,
  facts: ScriptOutcomeFacts,
): string {
  const { cleanupError, run } = options;
  if (cleanupError)
    return `Script completed, but isolated session cleanup failed: ${redactSensitiveText(cleanupError)}`;
  if (facts.outputError) return `Script failed: ${facts.outputError}`;
  if (!run.ok)
    return `Script failed: ${redactSensitiveText(run.error ?? "sandbox execution failed")}`;
  if (facts.rejectedFailureCategory)
    return `Script failed: ${countBrowserCalls(run.rejectedCallCount)} ${run.rejectedCallCount === 1 ? "was" : "were"} rejected before dispatch.`;
  if (facts.failedCallCount > 0)
    return `Script completed (${countBrowserCalls(run.callCount)}; ${facts.failedCallCount} returned failure for script handling).`;
  return `Script completed (${countBrowserCalls(run.callCount)}).`;
}

function describeScriptSessionCleanup(options: ScriptToolResultOptions): string {
  return options.sessionName && !options.cleanupError ? " Isolated script session closed." : "";
}

function getCleanupRetrySessionName(options: ScriptToolResultOptions): string | undefined {
  if (!options.cleanupError || !options.sessionName) return undefined;
  return options.sessionName;
}

function buildScriptResultText(
  summary: string,
  serializedData: string | undefined,
  diagnostic: ReturnType<typeof buildScriptDiagnostic> | undefined,
  cleanupRetrySessionName: string | undefined,
): string {
  const dataText = serializedData === undefined ? "" : `\n\n${serializedData}`;
  const diagnosticText = diagnostic ? `\n\n${formatAgentBrowserDiagnosticText(diagnostic)}` : "";
  const cleanupActionText = cleanupRetrySessionName
    ? `\n\nNext action: ${JSON.stringify({ args: createAgentBrowserScriptCloseArgs(cleanupRetrySessionName) })}`
    : "";
  return `${summary}${dataText}${diagnosticText}${cleanupActionText}`;
}

function buildScriptSessionDetails(
  options: ScriptToolResultOptions,
): ScriptSessionDetails | undefined {
  const { cleanupError, sessionName } = options;
  if (!sessionName) return undefined;
  const scriptSession: ScriptSessionDetails = {
    cleanup: cleanupError ? "failed" : "closed",
    closeCommandArgs: createAgentBrowserScriptCloseArgs(sessionName),
    launchAttempted: true,
    sessionName,
  };
  if (cleanupError) scriptSession.error = redactSensitiveText(cleanupError);
  return scriptSession;
}

function buildScriptRunDetails(run: AgentBrowserScriptRunResult, steps: ScriptStep[]) {
  const failedStepCount = steps.filter((step) => !step.ok).length;
  return {
    aborted: run.aborted,
    callCount: run.callCount,
    emitCount: run.emitCount,
    failedCallCount: Math.max(0, failedStepCount - run.rejectedCallCount),
    preDispatchRejectedCallCount: run.rejectedCallCount,
    successfulCallCount: steps.filter((step) => step.ok).length,
    timedOut: run.timedOut,
  };
}

export function buildScriptToolResult(options: ScriptToolResultOptions): AgentBrowserToolResult {
  const { innerResults, run } = options;
  const output = renderScriptOutput(run.data);
  const steps = run.steps.map((step) => ({ ...step, summary: redactSensitiveText(step.summary) }));
  const rejectedFailureCategory = getRejectedScriptFailureCategory(run, steps);
  const failureCategory = resolveScriptFailureCategory(
    options,
    output.outputError,
    rejectedFailureCategory,
  );
  const failed = failureCategory !== undefined || !run.ok;
  const diagnostic = failed
    ? buildScriptDiagnostic(options, output.outputError, failureCategory)
    : undefined;
  const scriptRun = buildScriptRunDetails(run, steps);
  const summary = `${describeScriptOutcome(options, {
    failedCallCount: scriptRun.failedCallCount,
    outputError: output.outputError,
    rejectedFailureCategory,
  })}${describeScriptSessionCleanup(options)}`;
  const cleanupRetrySessionName = getCleanupRetrySessionName(options);
  return {
    content: [
      {
        type: "text",
        text: buildScriptResultText(
          summary,
          output.serializedData,
          diagnostic,
          cleanupRetrySessionName,
        ),
      },
    ],
    details: {
      artifactManifest: getLatestScriptResultDetail(innerResults, "artifactManifest"),
      artifactRetentionSummary: getLatestScriptResultDetail(
        innerResults,
        "artifactRetentionSummary",
      ),
      artifacts: collectUniqueArtifacts(innerResults),
      artifactVerification: collectScriptArtifactVerification(innerResults),
      data: output.data,
      diagnostic,
      failureCategory,
      nextActions: cleanupRetrySessionName
        ? [buildScriptCloseNextAction(cleanupRetrySessionName)]
        : undefined,
      resultCategory: failed ? "failure" : "success",
      scriptRun,
      scriptSession: buildScriptSessionDetails(options),
      scriptSteps: steps,
      successCategory: failed ? undefined : "completed",
      summary,
    },
    isError: failed,
  };
}
