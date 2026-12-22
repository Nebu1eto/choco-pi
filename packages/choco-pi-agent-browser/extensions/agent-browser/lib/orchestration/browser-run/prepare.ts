import { copyFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { projectUpstreamGlobalFlags } from "../../argv-grammar.ts";
import { cleanupElectronLaunchResources } from "../../electron/cleanup.ts";
import { launchElectronApp } from "../../electron/launch.ts";
import { pathExists } from "../../fs-utils.ts";
import { withOwnedManagedSessionContext } from "../../managed-session-restore.ts";
import { getManagedSessionStateAccessValidationError } from "../../managed-session-state-policy.ts";
import { hasRuntimeType, type RuntimeRecord, type RuntimeValue } from "../../parsing.ts";
import { getAgentBrowserProcessEnvironment } from "../../process-environment.ts";
import { buildAgentBrowserResultCategoryDetails } from "../../results/categories.ts";
import {
  createFreshSessionName,
  extractCommandTokens,
  extractUpstreamCommandTokens,
  parseWaitCommandTokens,
} from "../../runtime.ts";
import { getSecureTempSessionId } from "../../temp.ts";
import {
  getUpstreamEffectiveBatchSteps,
  isBatchTokenList,
  parseBatchStdinJsonArray,
} from "../batch-stdin.ts";
import { getScreenshotPathTokenIndex } from "./artifact-paths.ts";
import {
  buildElectronHostFailureResult,
  getElectronLaunchFailureCategory,
} from "./final-result.ts";
import { planExecution } from "./prepare/execution-plan.ts";
import {
  buildPlanValidationFailure,
  resolvePromptRefSnapshot,
  runPreflightGuards,
} from "./prepare/preflight-guards.ts";
import type { PlannedExecution, PrepareScope } from "./prepare/prepare-scope.ts";
import { buildReadyRun } from "./prepare/ready-run.ts";
import { beginSessionPreparation, resolvePreparedCommand } from "./prepare/session-preparation.ts";
import { pinSessionTab } from "./prepare/tab-pinning.ts";
import { runWrapperShims } from "./prepare/wrapper-shims.ts";
import { buildManagedSessionOutcome } from "./session-state.ts";
import type {
  BrowserRunInputFields,
  BrowserRunOptions,
  PreparedAgentBrowserArgs,
  PrepareBrowserRunResult,
  ScreenshotArtifactRequest,
  ScreenshotPathRequest,
} from "./types.ts";

export { buildInvocationPreview } from "./prepare/ready-run.ts";
export { resolveSemanticActionVisibleRefArgs } from "./prepare/session-preparation.ts";
export {
  getExactSensitiveStdinValues,
  validateStdinCommandContract,
} from "./prepare/stdin-contract.ts";

export function normalizeRunInput(input: BrowserRunOptions["input"]): BrowserRunInputFields {
  const base = {
    redactedArgs: input.redactedArgs,
    toolArgs: input.toolArgs,
    toolStdin: input.toolStdin,
  };
  switch (input.kind) {
    case "electron":
      return {
        ...base,
        compiledElectron: input.compiledElectron,
        redactedCompiledElectron: input.redactedCompiledElectron,
      };
    case "job":
      return {
        ...base,
        compiledJob: input.compiledJob,
        redactedCompiledJob: input.redactedCompiledJob,
      };
    case "networkSourceLookup":
      return {
        ...base,
        compiledNetworkSourceLookup: input.compiledNetworkSourceLookup,
        redactedCompiledNetworkSourceLookup: input.redactedCompiledNetworkSourceLookup,
      };
    case "qa":
      return {
        ...base,
        compiledJob: input.compiledJob,
        compiledQaPreset: input.compiledQaPreset,
        redactedCompiledJob: input.redactedCompiledJob,
        redactedCompiledQaPreset: input.redactedCompiledQaPreset,
      };
    case "semanticAction":
      return {
        ...base,
        compiledSemanticAction: input.compiledSemanticAction,
        redactedCompiledSemanticAction: input.redactedCompiledSemanticAction,
      };
    case "sourceLookup":
      return {
        ...base,
        compiledSourceLookup: input.compiledSourceLookup,
        redactedCompiledSourceLookup: input.redactedCompiledSourceLookup,
      };
    case "script":
    case "args":
      return base;
    default: {
      const unhandledInput: never = input;
      return unhandledInput;
    }
  }
}

function getArtifactParentPathTokenIndex(commandTokens: string[]): number | undefined {
  if (commandTokens[0] === "download" && commandTokens.length >= 3) return 2;
  if (commandTokens[0] === "pdf" && commandTokens.length >= 2) return 1;
  if (commandTokens[0] === "state" && commandTokens[1] === "save" && commandTokens.length >= 3)
    return 2;
  if (commandTokens[0] === "wait") return parseWaitCommandTokens(commandTokens).downloadPathIndex;
  return undefined;
}

async function ensureArtifactParentDirectory(commandTokens: string[], cwd: string): Promise<void> {
  const pathIndex = getArtifactParentPathTokenIndex(commandTokens);
  if (pathIndex === undefined) return;
  const requestedPath = commandTokens[pathIndex];
  if (!requestedPath) return;
  await mkdir(dirname(resolve(cwd, requestedPath)), { recursive: true });
}

async function normalizeScreenshotPathInTokens(
  commandTokens: string[],
  cwd: string,
): Promise<{
  request?: ScreenshotPathRequest;
  tokens: string[];
}> {
  const scopedCommandTokens = extractCommandTokens(commandTokens);
  const projection = projectUpstreamGlobalFlags(scopedCommandTokens);
  const projectedPathTokenIndex = getScreenshotPathTokenIndex(projection.tokens);
  const scopedPathTokenIndex =
    projectedPathTokenIndex === undefined ? undefined : projection.indices[projectedPathTokenIndex];
  if (scopedPathTokenIndex === undefined) {
    return { tokens: commandTokens };
  }
  const screenshotPathTokenIndex =
    commandTokens.length - scopedCommandTokens.length + scopedPathTokenIndex;
  const requestedPath = commandTokens[screenshotPathTokenIndex];
  const absolutePath = resolve(cwd, requestedPath);
  await mkdir(dirname(absolutePath), { recursive: true });

  const tokens = [...commandTokens];
  tokens[screenshotPathTokenIndex] = absolutePath;
  const terminatorIndex = tokens.indexOf("--");
  if (terminatorIndex >= 0) {
    tokens.splice(terminatorIndex, 1);
  }

  return {
    request: {
      absolutePath,
      path: requestedPath,
    },
    tokens,
  };
}

async function prepareBatchScreenshotPaths(
  args: string[],
  stdin: string | undefined,
  cwd: string,
): Promise<PreparedAgentBrowserArgs | undefined> {
  const commandTokens = extractUpstreamCommandTokens(args);
  if (commandTokens[0] !== "batch") {
    return undefined;
  }
  const argumentSteps = getUpstreamEffectiveBatchSteps(commandTokens, undefined);
  if (argumentSteps.length > 0) {
    for (const step of argumentSteps) {
      const stepTokens = extractUpstreamCommandTokens(step);
      await ensureArtifactParentDirectory(stepTokens, cwd);
      if (stepTokens[0] === "screenshot") {
        await normalizeScreenshotPathInTokens(step, cwd);
      }
    }
    return undefined;
  }
  if (stdin === undefined) {
    return undefined;
  }
  const parsed = parseBatchStdinJsonArray(stdin);
  if (parsed.error || parsed.steps === undefined) {
    return undefined;
  }

  let changed = false;
  const batchScreenshotPathRequests: Array<ScreenshotPathRequest | undefined> = [];
  const preparedSteps = await Promise.all(
    parsed.steps.map(async (step, index) => {
      if (!isBatchTokenList(step)) {
        return step;
      }
      const upstreamStep = extractUpstreamCommandTokens(step);
      await ensureArtifactParentDirectory(upstreamStep, cwd);
      if (upstreamStep[0] !== "screenshot") {
        return step;
      }
      const normalized = await normalizeScreenshotPathInTokens(step, cwd);
      batchScreenshotPathRequests[index] = normalized.request;
      if (normalized.request) {
        changed = true;
      }
      return normalized.tokens;
    }),
  );

  return changed
    ? {
        args,
        batchScreenshotPathRequests,
        stdin: JSON.stringify(preparedSteps),
      }
    : undefined;
}

export async function prepareAgentBrowserArgs(
  args: string[],
  stdin: string | undefined,
  cwd: string,
): Promise<PreparedAgentBrowserArgs> {
  const preparedBatch = await prepareBatchScreenshotPaths(args, stdin, cwd);
  if (preparedBatch) {
    return preparedBatch;
  }

  const commandTokens = extractCommandTokens(args);
  await ensureArtifactParentDirectory(extractUpstreamCommandTokens(args), cwd);
  const normalized = await normalizeScreenshotPathInTokens(commandTokens, cwd);
  if (!normalized.request) {
    return { args };
  }

  const commandStartIndex = args.length - commandTokens.length;
  return {
    args: [...args.slice(0, commandStartIndex), ...normalized.tokens],
    screenshotPathRequest: normalized.request,
  };
}

async function repairScreenshotData(options: {
  cwd: string;
  data: RuntimeRecord<RuntimeValue>;
  request: ScreenshotPathRequest;
}): Promise<{ data: RuntimeRecord<RuntimeValue>; request: ScreenshotArtifactRequest }> {
  const { cwd, data, request } = options;
  const reportedPath = hasRuntimeType(data.path, "string") ? data.path : undefined;
  const reportedAbsolutePath = reportedPath ? resolve(cwd, reportedPath) : undefined;
  let status: ScreenshotArtifactRequest["status"] = (await pathExists(request.absolutePath))
    ? "saved"
    : "missing";
  let tempPath: string | undefined;

  if (reportedAbsolutePath && reportedAbsolutePath !== request.absolutePath) {
    tempPath = reportedAbsolutePath;
    if (status === "missing" && (await pathExists(reportedAbsolutePath))) {
      await mkdir(dirname(request.absolutePath), { recursive: true });
      await copyFile(reportedAbsolutePath, request.absolutePath);
      status = "repaired-from-temp";
    }
  }

  return {
    data: {
      ...data,
      path: request.absolutePath,
    },
    request: {
      ...request,
      status,
      tempPath,
    },
  };
}

export { repairScreenshotData };

function createPrepareScope(options: BrowserRunOptions): PrepareScope {
  const { params, state } = options;
  const agentBrowserProcessEnv = getAgentBrowserProcessEnvironment();
  const freshSessionOrdinal = state.freshSessionOrdinal;
  const fields = normalizeRunInput(options.input);
  return {
    agentBrowserProcessEnv,
    electronLaunch: undefined,
    fields,
    freshSessionName: createFreshSessionName(
      state.managedSessionBaseName,
      state.ephemeralSessionSeed,
      freshSessionOrdinal + 1,
    ),
    freshSessionOrdinal,
    managedSessionPolicyLock: undefined,
    options,
    resourcesTransferred: false,
    runtimeToolArgs: fields.toolArgs,
    runtimeToolStdin: fields.toolStdin,
    sessionMode:
      fields.compiledElectron?.action === "launch" ? "fresh" : (params.session_mode ?? "auto"),
  };
}

async function checkRawManagedStateAccess(
  scope: PrepareScope,
): Promise<PrepareBrowserRunResult | undefined> {
  const { redactedArgs } = scope.fields;
  const rawManagedStateAccessError = await getManagedSessionStateAccessValidationError({
    args: scope.runtimeToolArgs,
    cwd: scope.options.cwd,
    parentEnv: scope.agentBrowserProcessEnv,
    stdin: scope.runtimeToolStdin,
    trustedFirstBatchTabSelection: true,
  });
  if (!rawManagedStateAccessError) return undefined;
  return {
    kind: "early-result",
    result: {
      content: [{ type: "text", text: rawManagedStateAccessError }],
      details: {
        args: redactedArgs,
        ...buildAgentBrowserResultCategoryDetails({
          args: redactedArgs,
          errorText: rawManagedStateAccessError,
          succeeded: false,
          validationError: rawManagedStateAccessError,
        }),
        validationError: rawManagedStateAccessError,
      },
      isError: true,
    },
  };
}

async function launchElectronForRun(
  scope: PrepareScope,
): Promise<PrepareBrowserRunResult | undefined> {
  const { compiledElectron, redactedCompiledElectron } = scope.fields;
  if (compiledElectron?.action !== "launch") return undefined;
  const { signal, state } = scope.options;
  const launchResult = await launchElectronApp({ ...compiledElectron, signal });
  if (launchResult.ok) {
    scope.electronLaunch = {
      ...launchResult.value,
      record: { ...launchResult.value.record, ownerSessionId: getSecureTempSessionId() },
    };
    scope.runtimeToolArgs = ["connect", launchResult.value.connectArg];
    scope.runtimeToolStdin = undefined;
    return undefined;
  }
  const managedSessionOutcome = buildManagedSessionOutcome({
    activeAfter: state.managedSessionActive,
    activeBefore: state.managedSessionActive,
    attemptedSessionName: scope.freshSessionName,
    command: "connect",
    currentSessionName: state.managedSessionName,
    previousSessionName: state.managedSessionName,
    sessionMode: "fresh",
    succeeded: false,
  });
  return {
    kind: "early-result",
    result: buildElectronHostFailureResult({
      compiledElectron: redactedCompiledElectron ?? compiledElectron,
      errorText: launchResult.failure.error,
      failureCategory: getElectronLaunchFailureCategory(launchResult.failure),
      launchFailure: launchResult.failure,
      managedSessionOutcome,
      status: launchResult.failure.reason,
    }),
  };
}

async function prepareWithinSession(
  scope: PrepareScope,
  planned: PlannedExecution,
): Promise<PrepareBrowserRunResult> {
  const prep = beginSessionPreparation(scope, planned);
  const command = await resolvePreparedCommand(prep);
  const context = { command, prep };
  const { validationError } = prep.executionPlan;
  if (validationError) return buildPlanValidationFailure(context, validationError);
  const guardFailure = await runPreflightGuards(context);
  if (guardFailure) return guardFailure;
  const promptRefSnapshot = resolvePromptRefSnapshot(context);
  const shimResult = await runWrapperShims(context);
  if (shimResult) return shimResult;
  const pinning = await pinSessionTab(context, promptRefSnapshot);
  if (pinning.kind !== "pinning") return pinning;
  return buildReadyRun(context, pinning, promptRefSnapshot);
}

async function cleanupUntransferredElectronLaunch(scope: PrepareScope): Promise<void> {
  const { electronLaunch } = scope;
  if (!electronLaunch) return;
  const { implicitSessionCloseTimeoutMs, state } = scope.options;
  try {
    const cleanup = await cleanupElectronLaunchResources({
      child: electronLaunch.child,
      record: electronLaunch.record,
      timeoutMs: implicitSessionCloseTimeoutMs,
    });
    if (!cleanup.partial) return;
    state.electronLaunchRecords.set(cleanup.launchId, cleanup.record);
    state.electronChildProcesses.set(cleanup.launchId, electronLaunch.child);
  } catch {
    state.electronLaunchRecords.set(electronLaunch.record.launchId, electronLaunch.record);
    state.electronChildProcesses.set(electronLaunch.record.launchId, electronLaunch.child);
  }
}

async function releaseUntransferredResources(scope: PrepareScope): Promise<void> {
  if (scope.resourcesTransferred) return;
  await scope.managedSessionPolicyLock?.release();
  await cleanupUntransferredElectronLaunch(scope);
}

export async function prepareBrowserRun(
  options: BrowserRunOptions,
): Promise<PrepareBrowserRunResult> {
  const scope = createPrepareScope(options);
  const accessFailure = await checkRawManagedStateAccess(scope);
  if (accessFailure) return accessFailure;
  const launchFailure = await launchElectronForRun(scope);
  if (launchFailure) return launchFailure;
  try {
    const preparedArgs = await prepareAgentBrowserArgs(
      scope.runtimeToolArgs,
      scope.runtimeToolStdin,
      options.cwd,
    );
    const planned = await planExecution(scope, preparedArgs);
    return await withOwnedManagedSessionContext(planned.ownedManagedSession, () =>
      prepareWithinSession(scope, planned),
    );
  } finally {
    await releaseUntransferredResources(scope);
  }
}
