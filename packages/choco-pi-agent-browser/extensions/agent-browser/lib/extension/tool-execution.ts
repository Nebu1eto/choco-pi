import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  extractExplicitNamespace,
  extractExplicitSessionName,
  getAgentBrowserSessionIdentityKey,
  isAgentBrowserSessionIdentityKeyInNamespace,
  resolveAgentBrowserNamespace,
} from "../argv-grammar.ts";
import { parseArgvDescriptor } from "../argv-descriptor.ts";
import { getSuccessfulBatchCloseLifecycle } from "../batch-lifecycle.ts";
import { needsManagedSession } from "../command-policy.ts";
import {
  isCloseCommand,
  isOpenNavigationCommand,
  isRecordPageTransitionCommand,
  isUnverifiedPageTransitionCommand,
} from "../command-taxonomy.ts";
import type { AgentBrowserCompatibilityProfile } from "../compatibility-contract.ts";
import {
  getAgentBrowserExecutableFingerprintKey,
  resolveAgentBrowserExecutable,
} from "../executable-resolution.ts";
import type { AGENT_BROWSER_HOST_PARAMS } from "../input-modes/params.ts";
import {
  AGENT_BROWSER_SCRIPT_DEFAULT_TIMEOUT_MS,
  AGENT_BROWSER_SCRIPT_NAMESPACE,
  createAgentBrowserScriptSessionName,
  runAgentBrowserScript,
  type AgentBrowserScriptRunResult,
} from "../input-modes/script.ts";
import { isElectronLaunchRecord } from "../electron/launch.ts";
import {
  getSessionContextKey,
  runAgentBrowserTool,
  type AgentBrowserToolResult,
  type BrowserRunState,
} from "../orchestration/browser-run/index.ts";
import {
  ELECTRON_POST_COMMAND_STATUS_SETTLE_MS,
  ELECTRON_PROFILE_ISOLATION_DETAILS,
  handleElectronHostInput,
} from "../orchestration/electron-host/index.ts";
import {
  buildValidationFailureResult,
  resolveAgentBrowserInput,
} from "../orchestration/input-plan.ts";
import {
  applyAgentBrowserOutputPath,
  getAgentBrowserOutputPathValidationError,
} from "../orchestration/output-file.ts";
import {
  appendScriptSessionLease,
  buildScriptBrowserEnvelope,
  buildScriptToolResult,
} from "../orchestration/script-mode.ts";
import {
  hasRuntimeType,
  isRecord,
  isRuntimeArray,
  type RuntimeRecord,
  type RuntimeValue,
} from "../parsing.ts";
import {
  hasAgentBrowserExecutableContext,
  runAgentBrowserProcess,
  withAgentBrowserExecutableContext,
} from "../process.ts";
import {
  getAgentBrowserProcessEnvironment,
  withIsolatedAgentBrowserEnvironment,
} from "../process-environment.ts";
import { buildPromptPolicy, getLatestUserPrompt } from "../prompt-policy.ts";
import { formatSessionArtifactRetentionSummary } from "../results/artifact-manifest.ts";
import type { SessionArtifactManifest } from "../results/contracts.ts";
import {
  createFreshSessionName,
  extractUpstreamCommandTokens,
  isPlainTextInspectionArgs,
} from "../runtime.ts";
import { getCurrentToolCallAdmission } from "../tool-call-admission.ts";
import { getSecureTempSessionId } from "../temp.ts";
import { preflightWebMcpParams, type WebMcpOwner } from "../webmcp-policy.ts";
import {
  commandClosesAllSessions,
  commandTouchesArtifactLifecycle,
  getArtifactCommandSteps,
  getArtifactPreflightValidationError,
  getRecordingDestinationPreflightError,
  mergeBrowserRunArtifactManifest,
  mergeBrowserRunMap,
  resultReportsNoRecordingInProgress,
} from "./artifacts.ts";
import { deleteIdentityKeysInNamespace, isAttachedBrowserInvocation } from "./branch-restore.ts";
import {
  getOptionValue,
  getUnsupportedCapabilityError,
  getWebMcpOwner,
  isAbortSignalAborted,
} from "./compatibility.ts";
import {
  getCleanupResultsClosedManagedSessionIdentities,
  getElectronHostLaunchRecordsForInput,
  getTouchedElectronLaunchIds,
  mergeActiveElectronLaunchRecords,
  mergeElectronCleanupRecords,
  replaceWithActiveElectronLaunchRecords,
  shouldSerializeBrowserCommand,
  shouldSerializeElectronHostInput,
  syncElectronCleanupManagedSessions,
  syncOwnedManagedSessionsFromResult,
  trackOwnedManagedSession,
  untrackOwnedManagedSession,
} from "./managed-resources.ts";
import {
  appendActiveRecordingCleanupAction,
  clearSessionScopedBrowserState,
  closeScriptSessionLeaseWithinQueue,
  inspectUpstreamVersion,
  retireRecordingSession,
  syncRecordingReservationsFromResult,
  type ExtensionRuntimeState,
} from "./state.ts";

type AgentBrowserExecute = ToolDefinition<typeof AGENT_BROWSER_HOST_PARAMS>["execute"];
type AgentBrowserExecuteParams = Parameters<AgentBrowserExecute>[1];
type AgentBrowserOnUpdate = Parameters<AgentBrowserExecute>[3];
type AgentBrowserExecuteContext = Parameters<AgentBrowserExecute>[4];
type ResolvedAgentBrowserInput = Exclude<
  Awaited<ReturnType<typeof resolveAgentBrowserInput>>,
  { status: "invalid" }
>;
type ResolvedScriptInput = Extract<ResolvedAgentBrowserInput, { kind: "script" }>;
type ResolvedElectronInput = Extract<ResolvedAgentBrowserInput, { kind: "electron" }>;
type ToolCallAdmission = ReturnType<typeof getCurrentToolCallAdmission>;
type ScriptBrowserParams = Parameters<Parameters<typeof runAgentBrowserScript>[0]["dispatch"]>[0];
type ElectronHostLaunchRecords = ReturnType<typeof getElectronHostLaunchRecordsForInput>;

interface AgentBrowserToolInvocation {
  ctx: AgentBrowserExecuteContext;
  executeSelf: AgentBrowserExecute;
  onUpdate: AgentBrowserOnUpdate;
  params: AgentBrowserExecuteParams;
  signal: AbortSignal | undefined;
  toolCallId: string;
}

interface AgentBrowserToolExecutionOptions {
  admission: ToolCallAdmission;
  input: ResolvedAgentBrowserInput;
  invocation: AgentBrowserToolInvocation;
  outputPath: string | undefined;
  promptPolicy: ReturnType<typeof buildPromptPolicy>;
  state: ExtensionRuntimeState;
}

interface BrowserCommandPlan {
  callerOwnedSessionNamespace: string | undefined;
  callerOwnedSessionQueueKey: string | undefined;
  closeAllNamespace: string | undefined;
  closesAllSessions: boolean;
  explicitSessionName: string | undefined;
  serializeBrowserCommand: boolean;
  webMcpCommandTokens: string[];
  webMcpGeneration: number;
  webMcpInvocationId: string | undefined;
  webMcpOwner: WebMcpOwner;
  webMcpSessionKey: string;
  webMcpSubcommand: string | undefined;
}

interface BrowserRunBaseline {
  allowedDomainsBySession: BrowserRunState["allowedDomainsBySession"];
  artifactManifest: BrowserRunState["artifactManifest"];
  networkRoutesBySession: BrowserRunState["networkRoutesBySession"];
}

interface AttachedSessionRequest {
  known: boolean;
  requested: boolean;
}

interface BrowserResultIdentity {
  details: RuntimeRecord<RuntimeValue> | undefined;
  namespace: string | undefined;
  sessionName: string | undefined;
}

const NESTED_BATCH_STANDALONE_ERROR =
  "Nested batch snapshot --delta and WebMCP operations require standalone calls so revision identity, params preflight, action policy, and detached invocation ownership can be enforced before execution.";
const RECORDING_OWNERSHIP_CHANGED_ERROR =
  "Browser session ownership changed while recording destinations were checked; retry once with current state.";
const SCRIPT_SESSION_PERSISTENCE_ERROR =
  "script requires a persisted Pi session so its isolated browser-session cleanup lease survives restart; relaunch Pi without --no-session.";

function getRequestedOutputPath(params: AgentBrowserExecuteParams): string | undefined {
  return isRecord(params) && hasRuntimeType(params.output_path, "string")
    ? params.output_path
    : undefined;
}

function hasUnsafeNestedBatchStep(toolArgs: string[], toolStdin: string | undefined): boolean {
  const nestedSafetySteps = getArtifactCommandSteps(toolArgs, toolStdin);
  if (!nestedSafetySteps.batch) return false;
  return nestedSafetySteps.steps.some((step) => {
    const command = extractUpstreamCommandTokens(step);
    return (command[0] === "snapshot" && command.includes("--delta")) || command[0] === "webmcp";
  });
}

function withArtifactManifestDetails(
  result: AgentBrowserToolResult,
  artifactManifest: SessionArtifactManifest | undefined,
): AgentBrowserToolResult {
  if (!artifactManifest) return result;
  const priorDetails = isRecord(result.details) ? { ...result.details } : {};
  return {
    ...result,
    details: {
      ...priorDetails,
      artifactManifest,
      artifactRetentionSummary: formatSessionArtifactRetentionSummary(artifactManifest),
    },
  };
}

type AttachedSessionTransition = "add" | "delete" | "none";

function attachmentRemainsActive(
  result: AgentBrowserToolResult,
  details: RuntimeRecord<RuntimeValue> | undefined,
  attachment: AttachedSessionRequest,
): boolean {
  if (!attachment.requested && !attachment.known) return false;
  const outcome = isRecord(details?.managedSessionOutcome)
    ? details.managedSessionOutcome
    : undefined;
  return result.isError !== true || outcome?.activeAfter === true;
}

function withAttachedBrowserSession(
  result: AgentBrowserToolResult,
  details: RuntimeRecord<RuntimeValue> | undefined,
): AgentBrowserToolResult {
  return { ...result, details: { ...details, attachedBrowserSession: true } };
}

function getManagedSessionKey(state: ExtensionRuntimeState): string {
  return (
    getSessionContextKey(state.managedSessionName, state.managedSessionNamespace) ??
    state.managedSessionName
  );
}

function resolveEnvironmentNamespace(toolArgs: string[]): string | undefined {
  return resolveAgentBrowserNamespace(
    toolArgs,
    getAgentBrowserProcessEnvironment().AGENT_BROWSER_NAMESPACE,
  );
}

function isWebMcpPageClearingCommand(commandTokens: string[]): boolean {
  return (
    isCloseCommand(commandTokens[0]) ||
    isUnverifiedPageTransitionCommand(commandTokens[0], commandTokens[1]) ||
    isOpenNavigationCommand(commandTokens[0]) ||
    isRecordPageTransitionCommand(commandTokens)
  );
}

function isSameWebMcpPageOwner(owner: WebMcpOwner, current: WebMcpOwner): boolean {
  return (
    owner.session === current.session &&
    owner.namespace === current.namespace &&
    owner.generation === current.generation
  );
}

function createBrowserRunState(state: ExtensionRuntimeState): BrowserRunState {
  return {
    allowedDomainsBySession: state.allowedDomainsBySession,
    artifactManifest: state.artifactManifest,
    attachedSessionKeys: state.attachedSessionKeys,
    closedManagedSessionNames: new Set<string>(),
    electronChildProcesses: state.electronChildProcesses,
    electronLaunchRecords: state.electronLaunchRecords,
    ephemeralSessionSeed: state.ephemeralSessionSeed,
    freshSessionOrdinal: state.freshSessionOrdinal,
    managedSessionActive: state.managedSessionActive,
    managedSessionBaseName: state.managedSessionBaseName,
    managedSessionCompatibilityWorkaround: state.managedSessionCompatibilityWorkaround,
    managedSessionHeadedAutosaveDisabled: state.managedSessionHeadedAutosaveDisabled,
    managedSessionHeadedAutosaveInterval: state.managedSessionHeadedAutosaveInterval,
    managedSessionCwd: state.managedSessionCwd,
    managedSessionName: state.managedSessionName,
    managedSessionNamespace: state.managedSessionNamespace,
    managedSessionRestoreState: state.managedSessionRestoreState,
    networkRoutesBySession: state.networkRoutesBySession,
    ownedManagedSessions: state.ownedManagedSessions,
    sessionPageState: state.sessionPageState,
    traceOwners: state.traceOwners,
  };
}

function resetClosedManagedSession(state: ExtensionRuntimeState): void {
  state.managedSessionActive = false;
  state.managedSessionCompatibilityWorkaround = undefined;
  state.managedSessionHeadedAutosaveDisabled = false;
  state.managedSessionHeadedAutosaveInterval = undefined;
  state.managedSessionNamespace = undefined;
  state.freshSessionOrdinal += 1;
  state.managedSessionName = createFreshSessionName(
    state.managedSessionBaseName,
    state.ephemeralSessionSeed,
    state.freshSessionOrdinal,
  );
}

function getElectronCleanupResults(result: AgentBrowserToolResult): RuntimeValue[] {
  const { details } = result;
  return isRecord(details) &&
    isRecord(details.electron) &&
    isRecord(details.electron.cleanup) &&
    isRuntimeArray(details.electron.cleanup.results)
    ? details.electron.cleanup.results
    : [];
}

function getCleanedLaunchIds(cleanupRecords: RuntimeValue[]): Set<string> {
  const cleanedLaunchIds = new Set<string>();
  for (const cleanupResult of cleanupRecords) {
    if (isRecord(cleanupResult) && isElectronLaunchRecord(cleanupResult.record)) {
      cleanedLaunchIds.add(cleanupResult.record.launchId);
    }
  }
  return cleanedLaunchIds;
}

function createFailedScriptRun(): AgentBrowserScriptRunResult {
  return {
    callCount: 0,
    emitCount: 0,
    error: "Script sandbox execution failed.",
    failureCategory: "upstream-error",
    ok: false,
    rejectedCallCount: 0,
    steps: [],
  };
}

class ScriptModeExecution {
  cleanupError: string | undefined;
  readonly innerResults: AgentBrowserToolResult[] = [];
  leased = false;
  run: AgentBrowserScriptRunResult = createFailedScriptRun();
  readonly sessionName = createAgentBrowserScriptSessionName();
  private readonly admission: ToolCallAdmission;
  private readonly code: string;
  private readonly deadline: number;
  private readonly invocation: AgentBrowserToolInvocation;
  private readonly state: ExtensionRuntimeState;
  private readonly timeoutMs: number;

  constructor(options: AgentBrowserToolExecutionOptions, input: ResolvedScriptInput) {
    this.admission = options.admission;
    this.code = input.compiledScript.code;
    this.invocation = options.invocation;
    this.state = options.state;
    this.timeoutMs =
      options.invocation.params.timeout_ms ?? AGENT_BROWSER_SCRIPT_DEFAULT_TIMEOUT_MS;
    this.deadline = Date.now() + this.timeoutMs;
  }

  async execute(): Promise<void> {
    const { signal } = this.invocation;
    const scriptController = new AbortController();
    const abortScript = () => {
      scriptController.abort();
    };
    signal?.addEventListener("abort", abortScript, { once: true });
    if (signal?.aborted) scriptController.abort();
    this.state.activeScriptControllers.add(scriptController);
    let finishScriptExecution!: () => void;
    const scriptExecution = new Promise<void>((resolve) => {
      finishScriptExecution = resolve;
    });
    this.state.activeScriptExecutions.add(scriptExecution);
    try {
      this.run = await runAgentBrowserScript({
        beforeFirstCall: () => {
          this.leaseSession();
        },
        code: this.code,
        dispatch: (innerParams, innerSignal) => this.dispatch(innerParams, innerSignal),
        signal: scriptController.signal,
        timeoutMs: this.timeoutMs,
      });
    } catch {
    } finally {
      this.state.activeScriptControllers.delete(scriptController);
      signal?.removeEventListener("abort", abortScript);
      if (this.leased) await this.closeLease();
      this.state.activeScriptExecutions.delete(scriptExecution);
      finishScriptExecution();
    }
  }

  private leaseSession(): void {
    const { state } = this;
    appendScriptSessionLease(state.pi, this.sessionName, "active");
    trackOwnedManagedSession(
      state.ownedManagedSessions,
      this.sessionName,
      this.invocation.ctx.cwd,
      {
        namespace: AGENT_BROWSER_SCRIPT_NAMESPACE,
      },
    );
    state.managedSessionRestoreState.disable(this.sessionName, AGENT_BROWSER_SCRIPT_NAMESPACE);
    this.leased = true;
  }

  private async dispatch(
    innerParams: ScriptBrowserParams,
    innerSignal: AbortSignal,
  ): Promise<Awaited<ReturnType<typeof buildScriptBrowserEnvelope>>> {
    const { ctx, executeSelf, toolCallId } = this.invocation;
    const remainingMs = Math.max(1, this.deadline - Date.now());
    const innerTimeoutMs = Math.min(innerParams.timeoutMs ?? remainingMs, remainingMs);
    const runInnerCall = () =>
      withIsolatedAgentBrowserEnvironment(() =>
        executeSelf(
          `${toolCallId}:script:${this.innerResults.length + 1}`,
          {
            args: [
              "--namespace",
              AGENT_BROWSER_SCRIPT_NAMESPACE,
              "--session",
              this.sessionName,
              ...innerParams.args,
            ],
            stdin: innerParams.stdin,
            timeout_ms: innerTimeoutMs,
          },
          innerSignal,
          undefined,
          ctx,
        ),
      );
    const innerResult: AgentBrowserToolResult = this.admission
      ? await this.admission.gate.run(runInnerCall)
      : await runInnerCall();
    this.innerResults.push(innerResult);
    return buildScriptBrowserEnvelope(innerResult, innerParams.args, this.sessionName);
  }

  private async closeLease(): Promise<void> {
    const { state } = this;
    try {
      this.cleanupError = await state.artifactExecutionQueue.run(() =>
        state.managedSessionExecutionQueue.run(() =>
          closeScriptSessionLeaseWithinQueue(state, this.sessionName, this.invocation.ctx.cwd),
        ),
      );
    } catch {
      this.cleanupError = "The isolated script session cleanup operation failed.";
      try {
        appendScriptSessionLease(state.pi, this.sessionName, "failed");
      } catch {}
    }
  }
}

class AgentBrowserToolExecution {
  private readonly admission: ToolCallAdmission;
  private readonly browserBackedVersionCheck: boolean;
  private compatibilityProfile: AgentBrowserCompatibilityProfile | undefined;
  private compatibilityWarnings: readonly string[] = [];
  private readonly compiledElectron: ResolvedElectronInput["compiledElectron"] | undefined;
  private readonly input: ResolvedAgentBrowserInput;
  private readonly invocation: AgentBrowserToolInvocation;
  private readonly options: AgentBrowserToolExecutionOptions;
  private readonly outputPath: string | undefined;
  private readonly redactedCompiledElectron:
    | ResolvedElectronInput["redactedCompiledElectron"]
    | undefined;
  private readonly state: ExtensionRuntimeState;

  constructor(options: AgentBrowserToolExecutionOptions) {
    const { input } = options;
    this.options = options;
    this.admission = options.admission;
    this.input = input;
    this.invocation = options.invocation;
    this.outputPath = options.outputPath;
    this.state = options.state;
    this.compiledElectron = input.kind === "electron" ? input.compiledElectron : undefined;
    this.redactedCompiledElectron =
      input.kind === "electron" ? input.redactedCompiledElectron : undefined;
    const electronHostOnlyAction =
      this.compiledElectron !== undefined &&
      ["cleanup", "list", "status"].includes(this.compiledElectron.action);
    this.browserBackedVersionCheck =
      !electronHostOnlyAction && needsManagedSession(parseArgvDescriptor(input.toolArgs));
  }

  async run(): Promise<AgentBrowserToolResult> {
    const preflightError = await this.getPreflightValidationError();
    if (preflightError) return this.invalid(preflightError);
    const reentered = await this.reenterWithExecutableContext();
    if (reentered) return reentered;
    await this.inspectCompatibility();
    const unsupportedCapabilityError = getUnsupportedCapabilityError(
      this.compatibilityProfile,
      this.input.toolArgs,
      this.input.toolStdin,
    );
    if (unsupportedCapabilityError)
      return this.appendCompatibilityWarnings(this.invalid(unsupportedCapabilityError));
    if (this.input.kind === "script") return this.runScript(this.input);
    const electronHostResult = await this.runElectronHost();
    if (electronHostResult) return electronHostResult;
    return this.runBrowser();
  }

  private invalid(validationError: string): AgentBrowserToolResult {
    return buildValidationFailureResult({
      attemptedKind: this.input.kind,
      kind: "invalid",
      redactedArgs: this.input.redactedArgs,
      status: "invalid",
      toolArgs: this.input.toolArgs,
      toolStdin: this.input.toolStdin,
      validationError,
    });
  }

  private async getPreflightValidationError(): Promise<string | undefined> {
    const { state } = this;
    const { cwd } = this.invocation.ctx;
    const outputPathValidationError = getAgentBrowserOutputPathValidationError(
      this.outputPath,
      cwd,
    );
    if (outputPathValidationError) return outputPathValidationError;
    if (hasUnsafeNestedBatchStep(this.input.toolArgs, this.input.toolStdin))
      return NESTED_BATCH_STANDALONE_ERROR;
    const recordingPreflightGeneration = state.branchStateGeneration;
    const recordingDestinationError = await getRecordingDestinationPreflightError({
      activeRecordingReservations: state.activeRecordingReservations.values(),
      args: this.input.toolArgs,
      cwd,
      outputPath: this.outputPath,
      stdin: this.input.toolStdin,
    });
    if (recordingPreflightGeneration !== state.branchStateGeneration)
      return RECORDING_OWNERSHIP_CHANGED_ERROR;
    return recordingDestinationError;
  }

  private async reenterWithExecutableContext(): Promise<AgentBrowserToolResult | undefined> {
    const { ctx, executeSelf, onUpdate, params, signal, toolCallId } = this.invocation;
    if (
      !this.browserBackedVersionCheck ||
      hasAgentBrowserExecutableContext() ||
      signal?.aborted === true
    )
      return undefined;
    const processEnvironment = getAgentBrowserProcessEnvironment();
    const executable = await resolveAgentBrowserExecutable({
      cwd: ctx.cwd,
      path: processEnvironment.PATH ?? processEnvironment.Path,
      pathExt: processEnvironment.PATHEXT,
    });
    if (!executable || isAbortSignalAborted(signal)) return undefined;
    return withAgentBrowserExecutableContext(executable, () =>
      executeSelf(toolCallId, params, signal, onUpdate, ctx),
    );
  }

  private async inspectCompatibility(): Promise<void> {
    const { ctx, signal } = this.invocation;
    const { toolArgs } = this.input;
    if (
      !this.browserBackedVersionCheck ||
      isPlainTextInspectionArgs(toolArgs) ||
      isCloseCommand(extractUpstreamCommandTokens(toolArgs)[0]) ||
      signal?.aborted === true
    )
      return;
    const inspection =
      this.input.kind === "script"
        ? await withIsolatedAgentBrowserEnvironment(() =>
            inspectUpstreamVersion(this.state, ctx.cwd, signal),
          )
        : await inspectUpstreamVersion(this.state, ctx.cwd, signal);
    this.compatibilityWarnings = inspection.warnings;
    this.compatibilityProfile = inspection.profile;
  }

  private appendCompatibilityWarnings(result: AgentBrowserToolResult): AgentBrowserToolResult {
    const { compatibilityProfile, compatibilityWarnings } = this;
    if (compatibilityWarnings.length === 0) return result;
    if (compatibilityProfile?.executable)
      this.state.warnedUpstreamFingerprints.add(
        getAgentBrowserExecutableFingerprintKey(compatibilityProfile.executable),
      );
    const details = isRecord(result.details) ? result.details : {};
    return {
      ...result,
      content: [
        ...result.content,
        ...compatibilityWarnings.map((warning) => ({ type: "text" as const, text: warning })),
      ],
      details: { ...details, compatibilityWarnings: [...compatibilityWarnings] },
    };
  }

  private async applyUnserializedOutputPath(
    result: AgentBrowserToolResult,
    preserveTextContent = false,
  ): Promise<AgentBrowserToolResult> {
    const { outputPath, state } = this;
    if (
      !outputPath ||
      result.isError === true ||
      (isRecord(result.details) && result.details.resultCategory === "failure")
    )
      return result;
    return state.artifactExecutionQueue.run(async () => {
      const reservationError = await getArtifactPreflightValidationError({
        activeRecordingReservations: state.activeRecordingReservations.values(),
        args: [],
        cwd: this.invocation.ctx.cwd,
        outputPath,
      });
      if (reservationError) return this.invalid(reservationError);
      return applyAgentBrowserOutputPath({
        cwd: this.invocation.ctx.cwd,
        outputPath,
        preserveTextContent,
        result,
      });
    });
  }

  private async runScript(input: ResolvedScriptInput): Promise<AgentBrowserToolResult> {
    this.admission?.release();
    if (!this.invocation.ctx.sessionManager.getSessionFile()) {
      return buildValidationFailureResult({
        attemptedKind: "script",
        kind: "invalid",
        redactedArgs: [],
        status: "invalid",
        toolArgs: [],
        validationError: SCRIPT_SESSION_PERSISTENCE_ERROR,
      });
    }
    const scriptExecution = new ScriptModeExecution(this.options, input);
    await scriptExecution.execute();
    const scriptResult = withArtifactManifestDetails(
      buildScriptToolResult({
        cleanupError: scriptExecution.cleanupError,
        innerResults: scriptExecution.innerResults,
        run: scriptExecution.run,
        sessionName: scriptExecution.leased ? scriptExecution.sessionName : undefined,
      }),
      this.state.artifactManifest,
    );
    return this.applyUnserializedOutputPath(this.appendCompatibilityWarnings(scriptResult));
  }

  private async runElectronHost(): Promise<AgentBrowserToolResult | undefined> {
    if (this.admission) await this.admission.ready;
    const cleanup = this.compiledElectron?.action === "cleanup";
    const electronHostResult = cleanup
      ? await this.runElectronCleanupWithOutputPath()
      : await this.runSerializedElectronHostInput();
    if (!electronHostResult) return undefined;
    if (cleanup) return electronHostResult;
    return this.applyUnserializedOutputPath(this.appendCompatibilityWarnings(electronHostResult));
  }

  private runElectronCleanupWithOutputPath(): Promise<AgentBrowserToolResult | undefined> {
    const { outputPath, state } = this;
    return state.artifactExecutionQueue.run(async () => {
      const reservationError = outputPath
        ? await getArtifactPreflightValidationError({
            activeRecordingReservations: state.activeRecordingReservations.values(),
            args: [],
            cwd: this.invocation.ctx.cwd,
            outputPath,
          })
        : undefined;
      if (reservationError) return this.invalid(reservationError);
      const result = await this.runSerializedElectronHostInput();
      return result
        ? applyAgentBrowserOutputPath({ cwd: this.invocation.ctx.cwd, outputPath, result })
        : result;
    });
  }

  private runSerializedElectronHostInput(): Promise<AgentBrowserToolResult | undefined> {
    const pending = shouldSerializeElectronHostInput(this.compiledElectron)
      ? this.state.managedSessionExecutionQueue.run(() => this.runElectronHostInput())
      : this.runElectronHostInput();
    if (this.compiledElectron) this.admission?.release();
    return pending;
  }

  private async runElectronHostInput(): Promise<AgentBrowserToolResult | undefined> {
    const { compiledElectron, state } = this;
    const electronHostLaunchRecords = getElectronHostLaunchRecordsForInput({
      branchRecords: state.electronLaunchRecords,
      compiledElectron,
      ownedRecords: state.ownedElectronLaunchRecords,
    });
    const electronHostResult = await handleElectronHostInput({
      attachedSessionKeys: state.attachedSessionKeys,
      compiledElectron,
      cwd: this.invocation.ctx.cwd,
      electronChildProcesses: state.electronChildProcesses,
      electronLaunchRecords: electronHostLaunchRecords,
      implicitSessionCloseTimeoutMs: state.implicitSessionCloseTimeoutMs,
      managedSessionActive: state.managedSessionActive,
      managedSessionName: state.managedSessionName,
      managedSessionNamespace: state.managedSessionNamespace,
      managedSessionRestoreState: state.managedSessionRestoreState,
      ownedManagedSessions: state.ownedManagedSessions,
      ownerSessionId: getSecureTempSessionId(),
      redactedCompiledElectron: this.redactedCompiledElectron,
      sessionPageState: state.sessionPageState,
      signal: this.invocation.signal,
    });
    if (!electronHostResult || compiledElectron?.action !== "cleanup") return electronHostResult;
    return this.reconcileElectronCleanup(electronHostResult, electronHostLaunchRecords);
  }

  private reconcileElectronCleanup(
    electronHostResult: AgentBrowserToolResult,
    electronHostLaunchRecords: ElectronHostLaunchRecords,
  ): AgentBrowserToolResult {
    const { state } = this;
    state.branchStateGeneration += 1;
    const cleanupRecords = getElectronCleanupResults(electronHostResult);
    replaceWithActiveElectronLaunchRecords(
      state.ownedElectronLaunchRecords,
      electronHostLaunchRecords,
      getSecureTempSessionId(),
      state.branchOwnedElectronLaunchIds,
      getCleanedLaunchIds(cleanupRecords),
    );
    mergeElectronCleanupRecords(state.electronLaunchRecords, cleanupRecords);
    const cleanupNamespace =
      isRecord(electronHostResult.details) &&
      hasRuntimeType(electronHostResult.details.namespace, "string")
        ? electronHostResult.details.namespace
        : undefined;
    const closedSessionIdentities = getCleanupResultsClosedManagedSessionIdentities(
      cleanupRecords,
      cleanupNamespace,
    );
    syncElectronCleanupManagedSessions(
      state.ownedManagedSessions,
      cleanupRecords,
      cleanupNamespace,
    );
    for (const identity of closedSessionIdentities) {
      retireRecordingSession(state, identity.sessionName, identity.namespace);
      const closedSessionKey =
        getSessionContextKey(identity.sessionName, identity.namespace) ?? identity.sessionName;
      clearSessionScopedBrowserState(state, closedSessionKey);
      if (closedSessionKey === getManagedSessionKey(state)) resetClosedManagedSession(state);
    }
    return withArtifactManifestDetails(electronHostResult, state.artifactManifest);
  }

  private planBrowserCommand(): BrowserCommandPlan {
    const { state } = this;
    const { toolArgs } = this.input;
    const explicitSessionName = extractExplicitSessionName(toolArgs);
    const serializeBrowserCommand = shouldSerializeBrowserCommand({
      explicitNamespace: extractExplicitNamespace(toolArgs),
      explicitSessionName,
      managedSessionName: state.managedSessionName,
      ownedElectronLaunchRecords: state.ownedElectronLaunchRecords,
      ownedManagedSessions: state.ownedManagedSessions,
    });
    const callerOwnedSessionNamespace = explicitSessionName
      ? resolveEnvironmentNamespace(toolArgs)
      : undefined;
    const callerOwnedSessionQueueKey =
      !serializeBrowserCommand && explicitSessionName
        ? (getSessionContextKey(explicitSessionName, callerOwnedSessionNamespace) ??
          explicitSessionName)
        : undefined;
    const webMcpCommandTokens = extractUpstreamCommandTokens(toolArgs);
    const webMcpSubcommand =
      webMcpCommandTokens[0] === "webmcp" ? webMcpCommandTokens[1] : undefined;
    const webMcpSessionName = explicitSessionName ?? state.managedSessionName;
    const webMcpNamespace = explicitSessionName
      ? callerOwnedSessionNamespace
      : state.managedSessionNamespace;
    const webMcpSessionKey =
      getSessionContextKey(webMcpSessionName, webMcpNamespace) ?? webMcpSessionName;
    const webMcpGeneration = state.webMcpGenerationBySession.get(webMcpSessionKey) ?? 0;
    const closesAllSessions = commandClosesAllSessions(toolArgs, this.input.toolStdin);
    return {
      callerOwnedSessionNamespace,
      callerOwnedSessionQueueKey,
      closeAllNamespace: closesAllSessions ? resolveEnvironmentNamespace(toolArgs) : undefined,
      closesAllSessions,
      explicitSessionName,
      serializeBrowserCommand,
      webMcpCommandTokens,
      webMcpGeneration,
      webMcpInvocationId:
        webMcpSubcommand === "result" || webMcpSubcommand === "cancel"
          ? webMcpCommandTokens[2]
          : undefined,
      webMcpOwner: getWebMcpOwner({
        args: webMcpCommandTokens,
        generation: webMcpGeneration,
        namespace: webMcpNamespace,
        session: webMcpSessionName,
      }),
      webMcpSessionKey,
      webMcpSubcommand,
    };
  }

  private async getWebMcpPreflightError(plan: BrowserCommandPlan): Promise<string | undefined> {
    if (plan.webMcpSubcommand === "invoke") {
      try {
        await preflightWebMcpParams(
          getOptionValue(plan.webMcpCommandTokens, "--params"),
          this.invocation.ctx.cwd,
        );
      } catch (error) {
        return error instanceof Error
          ? error.message
          : "WebMCP params could not be checked safely.";
      }
      if (
        (this.state.webMcpGenerationBySession.get(plan.webMcpSessionKey) ?? 0) !==
        plan.webMcpGeneration
      )
        return "WebMCP session generation changed during params validation; inspect the current page before retrying.";
    }
    if (!plan.webMcpInvocationId) return undefined;
    try {
      this.state.webMcpInvocations.assertOwned(plan.webMcpInvocationId, plan.webMcpOwner);
    } catch (error) {
      return error instanceof Error ? error.message : "WebMCP invocation ownership check failed.";
    }
    return undefined;
  }

  private async runBrowser(): Promise<AgentBrowserToolResult> {
    const { outputPath, state } = this;
    const { toolArgs, toolStdin } = this.input;
    const plan = this.planBrowserCommand();
    const webMcpError = await this.getWebMcpPreflightError(plan);
    if (webMcpError) return this.invalid(webMcpError);
    if (!commandTouchesArtifactLifecycle(toolArgs, toolStdin, outputPath))
      return this.appendCompatibilityWarnings(await this.runWithinSessionQueue(plan));
    return state.artifactExecutionQueue.run(async () => {
      const artifactValidationError = await getArtifactPreflightValidationError({
        activeRecordingReservations: state.activeRecordingReservations.values(),
        args: toolArgs,
        cwd: this.invocation.ctx.cwd,
        outputPath,
        stdin: toolStdin,
      });
      if (!artifactValidationError)
        return this.appendCompatibilityWarnings(await this.runWithinSessionQueue(plan));
      return applyAgentBrowserOutputPath({
        cwd: this.invocation.ctx.cwd,
        outputPath,
        result: this.invalid(artifactValidationError),
      });
    });
  }

  private runWithinSessionQueue(plan: BrowserCommandPlan): Promise<AgentBrowserToolResult> {
    const pending = this.scheduleBrowserCommand(plan);
    this.admission?.release();
    return pending;
  }

  private scheduleBrowserCommand(plan: BrowserCommandPlan): Promise<AgentBrowserToolResult> {
    const { state } = this;
    const runBrowserCommand = () => this.runBrowserCommand(plan);
    if (plan.closesAllSessions) {
      return state.managedSessionExecutionQueue.run(() =>
        state.callerOwnedSessionExecutionQueues.runExclusive(
          plan.closeAllNamespace,
          runBrowserCommand,
        ),
      );
    }
    if (plan.serializeBrowserCommand)
      return state.managedSessionExecutionQueue.run(runBrowserCommand);
    if (plan.callerOwnedSessionQueueKey)
      return state.callerOwnedSessionExecutionQueues.run(
        plan.callerOwnedSessionQueueKey,
        plan.callerOwnedSessionNamespace,
        runBrowserCommand,
      );
    return runBrowserCommand();
  }

  private getAttachedSessionRequest(
    plan: BrowserCommandPlan,
    browserRunState: BrowserRunState,
  ): AttachedSessionRequest {
    const launchesElectron = this.compiledElectron?.action === "launch";
    const allocatesFreshManagedSession =
      plan.explicitSessionName === undefined &&
      (this.invocation.params.session_mode === "fresh" || launchesElectron);
    const reusableSessionKey = allocatesFreshManagedSession
      ? undefined
      : (plan.callerOwnedSessionQueueKey ??
        getSessionContextKey(
          browserRunState.managedSessionName,
          browserRunState.managedSessionNamespace,
        ));
    return {
      known:
        reusableSessionKey !== undefined && this.state.attachedSessionKeys.has(reusableSessionKey),
      requested: isAttachedBrowserInvocation(this.input.toolArgs) || launchesElectron,
    };
  }

  private async cancelPageWebMcpInvocations(
    plan: BrowserCommandPlan,
  ): Promise<AgentBrowserToolResult | undefined> {
    const { state } = this;
    const closing = isCloseCommand(plan.webMcpCommandTokens[0]);
    for (const [invocationId, owner] of state.webMcpOwnersByInvocation) {
      if (!isSameWebMcpPageOwner(owner, plan.webMcpOwner)) continue;
      const cancellation = await runAgentBrowserProcess({
        args: [
          ...(owner.namespace ? ["--namespace", owner.namespace] : []),
          "--session",
          owner.session,
          "webmcp",
          "cancel",
          invocationId,
        ],
        cwd: this.invocation.ctx.cwd,
        signal: this.invocation.signal,
        timeoutMs: this.invocation.params.timeout_ms,
      });
      const cancelled =
        !cancellation.spawnError &&
        cancellation.exitCode === 0 &&
        !cancellation.aborted &&
        !cancellation.timedOut;
      if (cancelled) state.webMcpInvocations.settle(invocationId, owner);
      else if (!closing)
        return this.invalid(
          "Pending WebMCP invocation cleanup failed; navigation was not attempted.",
        );
      else state.webMcpInvocations.takeOwned(owner);
      state.webMcpOwnersByInvocation.delete(invocationId);
    }
    return undefined;
  }

  private recordWebMcpOutcome(
    result: AgentBrowserToolResult,
    plan: BrowserCommandPlan,
    clearsWebMcpPage: boolean,
  ): void {
    const { state } = this;
    if (result.isError === true) return;
    const resultDetails = isRecord(result.details) ? result.details : undefined;
    const resultData = isRecord(resultDetails?.data) ? resultDetails.data : undefined;
    const detachedInvocationId = hasRuntimeType(resultData?.invocationId, "string")
      ? resultData.invocationId
      : undefined;
    if (
      plan.webMcpSubcommand === "invoke" &&
      plan.webMcpCommandTokens.includes("--detach") &&
      detachedInvocationId
    ) {
      state.webMcpInvocations.register({ invocationId: detachedInvocationId, ...plan.webMcpOwner });
      state.webMcpOwnersByInvocation.set(detachedInvocationId, plan.webMcpOwner);
    } else if (plan.webMcpInvocationId) {
      state.webMcpInvocations.settle(plan.webMcpInvocationId, plan.webMcpOwner);
      state.webMcpOwnersByInvocation.delete(plan.webMcpInvocationId);
    }
    if (clearsWebMcpPage && !isCloseCommand(plan.webMcpCommandTokens[0]))
      state.webMcpGenerationBySession.set(plan.webMcpSessionKey, plan.webMcpGeneration + 1);
  }

  private getResultIdentity(result: AgentBrowserToolResult): BrowserResultIdentity {
    const { toolArgs } = this.input;
    const details = isRecord(result.details) ? result.details : undefined;
    return {
      details,
      namespace: hasRuntimeType(details?.namespace, "string")
        ? details.namespace
        : resolveEnvironmentNamespace(toolArgs),
      sessionName: hasRuntimeType(details?.sessionName, "string")
        ? details.sessionName
        : extractExplicitSessionName(toolArgs),
    };
  }

  private getAttachedSessionTransition(
    result: AgentBrowserToolResult,
    details: RuntimeRecord<RuntimeValue> | undefined,
    attachment: AttachedSessionRequest,
  ): AttachedSessionTransition {
    const endsClosed = getSuccessfulBatchCloseLifecycle(details?.batchSteps)?.endsClosed;
    const keepsAttachment = attachmentRemainsActive(result, details, attachment);
    if (details?.closeAllApplied === true)
      return keepsAttachment && endsClosed === false ? "add" : "none";
    const closesAttachedSession =
      (result.isError !== true &&
        isCloseCommand(extractUpstreamCommandTokens(this.input.toolArgs)[0])) ||
      endsClosed === true;
    if (closesAttachedSession) return "delete";
    return keepsAttachment ? "add" : "none";
  }

  private syncAttachedSessionKeys(
    result: AgentBrowserToolResult,
    identity: BrowserResultIdentity,
    attachment: AttachedSessionRequest,
  ): AgentBrowserToolResult {
    const { attachedSessionKeys } = this.state;
    const { details, namespace, sessionName } = identity;
    const sessionKey = getSessionContextKey(sessionName, namespace) ?? sessionName;
    const transition = this.getAttachedSessionTransition(result, details, attachment);
    if (details?.closeAllApplied === true)
      deleteIdentityKeysInNamespace(attachedSessionKeys, namespace);
    if (!sessionKey || transition === "none") return result;
    if (transition === "delete") {
      attachedSessionKeys.delete(sessionKey);
      return result;
    }
    attachedSessionKeys.add(sessionKey);
    return withAttachedBrowserSession(result, details);
  }

  private retireClosedRecordingSessions(
    result: AgentBrowserToolResult,
    identity: BrowserResultIdentity,
    browserRunState: BrowserRunState,
  ): void {
    const { state } = this;
    const handledBatchCloseKeys = syncRecordingReservationsFromResult(state, result);
    if (identity.details?.closeAllApplied === true) {
      for (const [sessionKey, reservation] of Array.from(state.activeRecordingReservations)) {
        if (isAgentBrowserSessionIdentityKeyInNamespace(sessionKey, identity.namespace)) {
          retireRecordingSession(state, reservation.sessionName, reservation.namespace);
        }
      }
    }
    for (const closedSessionKey of browserRunState.closedManagedSessionNames) {
      if (handledBatchCloseKeys.has(closedSessionKey)) continue;
      const reservation = state.activeRecordingReservations.get(closedSessionKey);
      if (reservation)
        retireRecordingSession(state, reservation.sessionName, reservation.namespace);
    }
    if (identity.sessionName && resultReportsNoRecordingInProgress(result)) {
      retireRecordingSession(state, identity.sessionName, identity.namespace);
    }
  }

  private mergeBrowserRunResult(
    result: AgentBrowserToolResult,
    identity: BrowserResultIdentity,
    browserRunState: BrowserRunState,
    baseline: BrowserRunBaseline,
  ): AgentBrowserToolResult {
    const { state } = this;
    state.allowedDomainsBySession = mergeBrowserRunMap(
      state.allowedDomainsBySession,
      baseline.allowedDomainsBySession,
      browserRunState.allowedDomainsBySession,
    );
    state.networkRoutesBySession = mergeBrowserRunMap(
      state.networkRoutesBySession,
      baseline.networkRoutesBySession,
      browserRunState.networkRoutesBySession,
    );
    state.artifactManifest = mergeBrowserRunArtifactManifest(
      state.artifactManifest,
      baseline.artifactManifest,
      browserRunState.artifactManifest,
    );
    this.retireClosedRecordingSessions(result, identity, browserRunState);
    let mergedResult = result;
    if (identity.sessionName) {
      const reservation = state.activeRecordingReservations.get(
        getAgentBrowserSessionIdentityKey(identity.sessionName, identity.namespace),
      );
      if (reservation) mergedResult = appendActiveRecordingCleanupAction(mergedResult, reservation);
    }
    return withArtifactManifestDetails(mergedResult, state.artifactManifest);
  }

  private commitManagedSessionState(
    result: AgentBrowserToolResult,
    plan: BrowserCommandPlan,
    browserRunState: BrowserRunState,
  ): void {
    const { state } = this;
    state.freshSessionOrdinal = Math.max(
      state.freshSessionOrdinal,
      browserRunState.freshSessionOrdinal,
    );
    state.managedSessionActive = browserRunState.managedSessionActive;
    state.managedSessionCompatibilityWorkaround =
      browserRunState.managedSessionCompatibilityWorkaround;
    state.managedSessionHeadedAutosaveDisabled =
      browserRunState.managedSessionHeadedAutosaveDisabled === true;
    state.managedSessionHeadedAutosaveInterval =
      browserRunState.managedSessionHeadedAutosaveInterval;
    state.managedSessionCwd = browserRunState.managedSessionCwd;
    state.managedSessionName = browserRunState.managedSessionName;
    state.managedSessionNamespace = browserRunState.managedSessionNamespace;
    for (const closedSessionName of browserRunState.closedManagedSessionNames) {
      untrackOwnedManagedSession(state.ownedManagedSessions, closedSessionName);
    }
    syncOwnedManagedSessionsFromResult(
      state.ownedManagedSessions,
      result,
      browserRunState.managedSessionCwd,
    );
    mergeActiveElectronLaunchRecords(
      state.ownedElectronLaunchRecords,
      state.electronLaunchRecords,
      {
        branchOwnedLaunchIds: state.branchOwnedElectronLaunchIds,
        ownerSessionId: getSecureTempSessionId(),
        touchedLaunchIds: result.isError
          ? undefined
          : getTouchedElectronLaunchIds(
              plan.explicitSessionName ?? browserRunState.managedSessionName,
              state.electronLaunchRecords,
              plan.explicitSessionName
                ? resolveEnvironmentNamespace(this.input.toolArgs)
                : browserRunState.managedSessionNamespace,
            ),
      },
    );
    if (plan.serializeBrowserCommand) state.branchStateGeneration += 1;
  }

  private async runBrowserCommand(plan: BrowserCommandPlan): Promise<AgentBrowserToolResult> {
    const { state } = this;
    const { ctx, onUpdate, params, signal } = this.invocation;
    const branchRestoreGenerationAtStart = state.branchRestoreGeneration;
    const generationAtStart = state.branchStateGeneration;
    const sessionPageStateUpdate = state.sessionPageState.beginUpdate(
      plan.explicitSessionName ? plan.webMcpSessionKey : getManagedSessionKey(state),
    );
    const browserRunState = createBrowserRunState(state);
    const baseline: BrowserRunBaseline = {
      allowedDomainsBySession: browserRunState.allowedDomainsBySession,
      artifactManifest: browserRunState.artifactManifest,
      networkRoutesBySession: browserRunState.networkRoutesBySession,
    };
    const attachment = this.getAttachedSessionRequest(plan, browserRunState);
    const clearsWebMcpPage = isWebMcpPageClearingCommand(plan.webMcpCommandTokens);
    if (clearsWebMcpPage) {
      const cancellationFailure = await this.cancelPageWebMcpInvocations(plan);
      if (cancellationFailure) return cancellationFailure;
    }
    let result = await runAgentBrowserTool({
      ctx,
      cwd: ctx.cwd,
      electronPostCommandStatusSettleMs: ELECTRON_POST_COMMAND_STATUS_SETTLE_MS,
      electronProfileIsolationDetails: ELECTRON_PROFILE_ISOLATION_DETAILS,
      implicitSessionCloseTimeoutMs: state.implicitSessionCloseTimeoutMs,
      implicitSessionIdleTimeoutMs: state.implicitSessionIdleTimeoutMs,
      input: this.input,
      onUpdate,
      params,
      establishAttachedBrowserSession: attachment.requested && !attachment.known,
      preserveAttachedBrowserSession: attachment.requested || attachment.known,
      promptPolicy: this.options.promptPolicy,
      sessionPageStateUpdate,
      snapshotIdentityBySession: state.snapshotIdentityBySession,
      snapshotRevisionStore: state.snapshotRevisionStore,
      signal,
      state: browserRunState,
    });
    this.recordWebMcpOutcome(result, plan, clearsWebMcpPage);
    const branchRestoreStillCurrent =
      branchRestoreGenerationAtStart === state.branchRestoreGeneration;
    const identity = this.getResultIdentity(result);
    if (branchRestoreStillCurrent) {
      result = this.syncAttachedSessionKeys(result, identity, attachment);
      result = this.mergeBrowserRunResult(result, identity, browserRunState, baseline);
    }
    if (plan.serializeBrowserCommand || generationAtStart === state.branchStateGeneration)
      this.commitManagedSessionState(result, plan, browserRunState);
    return applyAgentBrowserOutputPath({
      cwd: ctx.cwd,
      outputPath: this.outputPath,
      preserveTextContent: Array.isArray(params.args) && params.args.includes("--json"),
      result,
    });
  }
}

export async function executeAgentBrowserTool(
  state: ExtensionRuntimeState,
  executeSelf: AgentBrowserExecute,
  toolCallId: string,
  params: AgentBrowserExecuteParams,
  signal: AbortSignal | undefined,
  onUpdate: AgentBrowserOnUpdate,
  ctx: AgentBrowserExecuteContext,
): Promise<AgentBrowserToolResult> {
  const admission = getCurrentToolCallAdmission();
  const promptPolicy = buildPromptPolicy(getLatestUserPrompt(ctx.sessionManager.getBranch()));
  const outputPath = getRequestedOutputPath(params);
  const resolvedInput = await resolveAgentBrowserInput({
    getBatchPreflightValidationError: (args, stdin) =>
      getArtifactPreflightValidationError({ args, cwd: ctx.cwd, outputPath, stdin }),
    managedSessionActive: state.managedSessionActive,
    params,
  });
  if (resolvedInput.status === "invalid") {
    return buildValidationFailureResult(resolvedInput);
  }
  return new AgentBrowserToolExecution({
    admission,
    input: resolvedInput,
    invocation: { ctx, executeSelf, onUpdate, params, signal, toolCallId },
    outputPath,
    promptPolicy,
    state,
  }).run();
}
