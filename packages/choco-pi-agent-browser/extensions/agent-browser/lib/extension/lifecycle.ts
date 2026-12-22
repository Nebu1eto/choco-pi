import type { ChildProcess } from "node:child_process";

import type {
  BeforeAgentStartEvent,
  BeforeAgentStartEventResult,
  ExtensionAPI,
  ExtensionContext,
  ToolCallEvent,
  ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import {
  isDirectAgentBrowserBashAllowed,
  isHarmlessAgentBrowserInspectionCommand,
  looksLikeDirectAgentBrowserBash,
} from "../bash-guard.ts";
import { loadAgentBrowserConfig } from "../config.ts";
import { forgetManagedSessionRestoreConfig } from "../managed-session-restore.ts";
import type { AllowedDomainsPolicy } from "../navigation-policy.ts";
import type { TraceOwner } from "../orchestration/browser-run/index.ts";
import { getActiveElectronRecords } from "../orchestration/browser-run/session-state.ts";
import {
  cleanupActiveElectronHostLaunches,
  type ElectronLaunchRecord,
} from "../orchestration/electron-host/index.ts";
import { hasRuntimeType } from "../parsing.ts";
import { buildAgentBrowserToolResultPatch } from "../pi-tool-rendering.ts";
import {
  PROJECT_RULE_PROMPT,
  buildBrowserDefaultProfileGuideline,
  buildBrowserExecutablePathGuideline,
} from "../playbook.ts";
import {
  buildPromptPolicy,
  getLatestUserPrompt,
  shouldAppendBrowserSystemPrompt,
} from "../prompt-policy.ts";
import {
  appendRecordingReservationTransition,
  type ActiveRecordingReservation,
} from "../recording-reservations.ts";
import type { NetworkRouteRecord } from "../results/contracts.ts";
import { cleanupSecureTempArtifacts, runWithSecureTempSession } from "../temp.ts";
import { runBranchRestoreForGeneration } from "./branch-restore.ts";
import { isBashToolCallEvent, shouldIncludeProjectConfig } from "./compatibility.ts";
import {
  closeOwnedManagedSessions,
  closeOwnedManagedSessionsExcept,
  getCleanupResultsClosedManagedSessionIdentities,
  getCleanupResultsPreservedUserDataDirs,
  getOffBranchOwnedElectronLaunchRecords,
  syncElectronCleanupManagedSessions,
} from "./managed-resources.ts";
import {
  captureSessionBranch,
  recoverScriptSessionLeasesWithinQueue,
  registerWebSearchToolIfAvailable,
  restoreBranchBackedState,
  retireRecordingSession,
  type ExtensionRuntimeState,
} from "./state.ts";

async function registerSessionWebSearchTool(
  state: ExtensionRuntimeState,
  ctx: ExtensionContext,
  cwd: string,
  isCurrentGeneration: () => boolean,
): Promise<void> {
  const configState = await loadAgentBrowserConfig({
    cwd,
    includeProjectConfig: shouldIncludeProjectConfig(ctx),
  });
  if (isCurrentGeneration()) registerWebSearchToolIfAvailable(state, configState);
}

async function handleSessionStart(
  state: ExtensionRuntimeState,
  ctx: ExtensionContext,
): Promise<void> {
  state.branchRestoreGeneration += 1;
  const restoreGeneration = state.branchRestoreGeneration;
  const isCurrentGeneration = () => restoreGeneration === state.branchRestoreGeneration;
  const snapshot = captureSessionBranch(ctx);
  const restored = restoreBranchBackedState(state, snapshot, { resetRuntimeOwnership: true });
  state.electronChildProcesses = new Map<string, ChildProcess>();
  await Promise.all([
    registerSessionWebSearchTool(state, ctx, snapshot.cwd, isCurrentGeneration),
    state.artifactExecutionQueue.run(() =>
      state.managedSessionExecutionQueue.run(() =>
        isCurrentGeneration()
          ? recoverScriptSessionLeasesWithinQueue(
              state,
              restored.branch,
              restored.cwd,
              isCurrentGeneration,
            )
          : Promise.resolve(),
      ),
    ),
  ]);
}

async function handleSessionTree(
  state: ExtensionRuntimeState,
  ctx: ExtensionContext,
): Promise<void> {
  state.branchRestoreGeneration += 1;
  const restoreGeneration = state.branchRestoreGeneration;
  const snapshot = captureSessionBranch(ctx);
  for (const controller of state.activeScriptControllers) controller.abort();
  await runBranchRestoreForGeneration({
    artifactQueue: state.artifactExecutionQueue,
    generation: restoreGeneration,
    isCurrent: (generation) => generation === state.branchRestoreGeneration,
    managedSessionQueue: state.managedSessionExecutionQueue,
    recover: (restored, isCurrent) =>
      recoverScriptSessionLeasesWithinQueue(state, restored.branch, restored.cwd, isCurrent),
    restore: () => restoreBranchBackedState(state, snapshot, { resetRuntimeOwnership: false }),
    waitForActiveScripts: async () => {
      await Promise.allSettled(Array.from(state.activeScriptExecutions));
    },
  });
}

interface ShutdownScope {
  readonly cwd: string;
  readonly ownsLiveActivation: () => boolean;
  readonly quitting: boolean;
}

function retireOwnerRecordingSession(
  state: ExtensionRuntimeState,
  scope: ShutdownScope,
): (owner: { namespace?: string; sessionName: string }) => void {
  return (owner) => {
    if (scope.ownsLiveActivation())
      retireRecordingSession(state, owner.sessionName, owner.namespace);
  };
}

async function closeShutdownManagedSessions(
  state: ExtensionRuntimeState,
  scope: ShutdownScope,
): Promise<void> {
  if (scope.quitting) {
    await closeOwnedManagedSessions(
      state.ownedManagedSessions,
      state.managedSessionRestoreState,
      state.implicitSessionCloseTimeoutMs,
      state.attachedSessionKeys,
      retireOwnerRecordingSession(state, scope),
    );
    return;
  }
  await closeOwnedManagedSessionsExcept(
    state.ownedManagedSessions,
    state.managedSessionRestoreState,
    state.managedSessionActive ? state.managedSessionName : undefined,
    state.implicitSessionCloseTimeoutMs,
    state.attachedSessionKeys,
    state.managedSessionActive ? state.managedSessionNamespace : undefined,
    retireOwnerRecordingSession(state, scope),
  );
}

async function cleanupShutdownResources(
  state: ExtensionRuntimeState,
  scope: ShutdownScope,
): Promise<string[]> {
  const { quitting } = scope;
  const activeProfileDirs = quitting
    ? []
    : getActiveElectronRecords(state.electronLaunchRecords).map((record) => record.userDataDir);
  const electronRecordsToCleanup = quitting
    ? state.ownedElectronLaunchRecords
    : getOffBranchOwnedElectronLaunchRecords(
        state.ownedElectronLaunchRecords,
        state.electronLaunchRecords,
      );
  const electronCleanupResults = await cleanupActiveElectronHostLaunches({
    attachedSessionKeys: state.attachedSessionKeys,
    cwd: scope.cwd,
    electronChildProcesses: state.electronChildProcesses,
    electronLaunchRecords: electronRecordsToCleanup,
    managedSessionRestoreState: state.managedSessionRestoreState,
    ownedManagedSessions: state.ownedManagedSessions,
    timeoutMs: state.implicitSessionCloseTimeoutMs,
  });
  const preservedElectronProfileDirs = [
    ...new Set([
      ...activeProfileDirs,
      ...getCleanupResultsPreservedUserDataDirs(electronCleanupResults),
    ]),
  ];
  syncElectronCleanupManagedSessions(state.ownedManagedSessions, electronCleanupResults);
  const retireOwner = retireOwnerRecordingSession(state, scope);
  for (const identity of getCleanupResultsClosedManagedSessionIdentities(electronCleanupResults))
    retireOwner(identity);
  await closeShutdownManagedSessions(state, scope);
  return preservedElectronProfileDirs;
}

function persistRecordingReservations(pi: ExtensionAPI, state: ExtensionRuntimeState): void {
  for (const reservation of state.recordingSessionTombstonesToPersist.values()) {
    try {
      appendRecordingReservationTransition(pi, { reservation, state: "closed" });
    } catch {}
  }
  for (const reservation of state.activeRecordingReservations.values()) {
    try {
      appendRecordingReservationTransition(pi, { reservation, state: "active" });
    } catch {}
  }
}

function resetSessionScopedState(state: ExtensionRuntimeState): void {
  state.managedSessionActive = false;
  state.managedSessionCompatibilityWorkaround = undefined;
  state.managedSessionHeadedAutosaveDisabled = false;
  state.managedSessionHeadedAutosaveInterval = undefined;
  state.managedSessionNamespace = undefined;
  state.sessionPageState.reset();
  state.traceOwners = new Map<string, TraceOwner>();
  state.artifactManifest = undefined;
  state.activeRecordingReservations = new Map<string, ActiveRecordingReservation>();
  state.recordingSessionTombstones = new Map<string, ActiveRecordingReservation>();
  state.recordingSessionTombstonesToPersist = new Map<string, ActiveRecordingReservation>();
  state.allowedDomainsBySession = new Map<string, AllowedDomainsPolicy>();
  state.attachedSessionKeys = new Set<string>();
  state.networkRoutesBySession = new Map<string, NetworkRouteRecord[]>();
  state.electronLaunchRecords = new Map<string, ElectronLaunchRecord>();
  state.ownedElectronLaunchRecords = new Map<string, ElectronLaunchRecord>();
  state.branchOwnedElectronLaunchIds = new Set<string>();
  state.electronChildProcesses = new Map<string, ChildProcess>();
  state.ownedManagedSessions.clear();
}

async function handleSessionShutdown(
  pi: ExtensionAPI,
  state: ExtensionRuntimeState,
  sessionId: string,
  ctxCwd: string | undefined,
  quitting: boolean,
): Promise<void> {
  const shutdownCwd = ctxCwd ?? state.managedSessionCwd;
  for (const controller of state.activeScriptControllers) controller.abort();
  await Promise.allSettled(Array.from(state.activeScriptExecutions));
  state.branchRestoreGeneration += 1;
  state.branchStateGeneration += 1;
  const shutdownGeneration = state.branchRestoreGeneration;
  const scope: ShutdownScope = {
    cwd: shutdownCwd,
    ownsLiveActivation: () => state.branchRestoreGeneration === shutdownGeneration,
    quitting,
  };
  let preservedElectronProfileDirs: string[] = [];
  await state.artifactExecutionQueue.run(() =>
    state.managedSessionExecutionQueue.run(async () => {
      preservedElectronProfileDirs = await cleanupShutdownResources(state, scope);
    }),
  );
  if (scope.ownsLiveActivation()) {
    persistRecordingReservations(pi, state);
    resetSessionScopedState(state);
  }
  forgetManagedSessionRestoreConfig(sessionId);
  await cleanupSecureTempArtifacts(sessionId, { preservePaths: preservedElectronProfileDirs });
}

async function buildProjectConfigGuidance(ctx: ExtensionContext): Promise<string> {
  const runtimeConfig = await loadAgentBrowserConfig({
    cwd: ctx.cwd,
    includeProjectConfig: shouldIncludeProjectConfig(ctx),
  });
  const browserGuidance = [
    runtimeConfig.browserExecutablePathScope === "project"
      ? buildBrowserExecutablePathGuideline(runtimeConfig.browserExecutablePath)
      : undefined,
    runtimeConfig.browserDefaultProfileScope === "project"
      ? buildBrowserDefaultProfileGuideline(runtimeConfig.browserDefaultProfile)
      : undefined,
  ].filter((line): line is string => hasRuntimeType(line, "string") && line.length > 0);
  if (browserGuidance.length === 0) return "";
  return `\n\nProject agent_browser config guidance:\n${browserGuidance.map((line) => `- ${line}`).join("\n")}`;
}

async function handleBeforeAgentStart(
  event: BeforeAgentStartEvent,
  ctx: ExtensionContext,
): Promise<BeforeAgentStartEventResult | undefined> {
  const prompt =
    event.messageType === "user"
      ? event.prompt
      : getLatestUserPrompt(ctx.sessionManager.getBranch());
  if (!shouldAppendBrowserSystemPrompt(prompt)) {
    return undefined;
  }
  const { systemPrompt } = event;
  const projectConfigGuidance = await buildProjectConfigGuidance(ctx);
  return {
    systemPrompt: `${systemPrompt}\n\n${PROJECT_RULE_PROMPT}${projectConfigGuidance}`,
  };
}

async function handleToolCall(
  event: ToolCallEvent,
  ctx: ExtensionContext,
): Promise<ToolCallEventResult | undefined> {
  const promptPolicy = buildPromptPolicy(getLatestUserPrompt(ctx.sessionManager.getBranch()));
  if (
    isBashToolCallEvent(event) &&
    !promptPolicy.allowLegacyAgentBrowserBash &&
    looksLikeDirectAgentBrowserBash(event.input.command) &&
    !isHarmlessAgentBrowserInspectionCommand(event.input.command) &&
    !(await isDirectAgentBrowserBashAllowed(ctx.cwd))
  ) {
    return {
      block: true,
      reason:
        "Use the native agent_browser tool instead of bash for agent-browser in this environment.",
    };
  }
  return undefined;
}

export function registerExtensionLifecycleHandlers(
  pi: ExtensionAPI,
  state: ExtensionRuntimeState,
): void {
  pi.on("session_start", (_event, ctx) =>
    runWithSecureTempSession(ctx.sessionManager.getSessionId(), () =>
      handleSessionStart(state, ctx),
    ),
  );
  pi.on("session_tree", (_event, ctx) =>
    runWithSecureTempSession(ctx.sessionManager.getSessionId(), () =>
      handleSessionTree(state, ctx),
    ),
  );
  pi.on("session_shutdown", (event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId();
    return runWithSecureTempSession(sessionId, () =>
      handleSessionShutdown(pi, state, sessionId, ctx.cwd, event.reason === "quit"),
    );
  });
  pi.on("before_agent_start", handleBeforeAgentStart);
  pi.on("tool_call", handleToolCall);
  pi.on("tool_result", (event) => buildAgentBrowserToolResultPatch(event));
}
