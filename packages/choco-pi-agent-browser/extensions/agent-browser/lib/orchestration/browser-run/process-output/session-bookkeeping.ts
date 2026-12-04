import { isAgentBrowserSessionIdentityKeyInNamespace } from "../../../argv-grammar.ts";
import {
  isCloseCommand,
  isOpenNavigationCommand,
  isRecordPageTransitionCommand,
  isUnverifiedPageTransitionCommand,
} from "../../../command-taxonomy.ts";
import {
  hasRuntimeType,
  isRecord,
  isRuntimeArray,
  type RuntimeRecord,
  type RuntimeValue,
} from "../../../parsing.ts";
import { extractUpstreamCommandTokens } from "../../../runtime.ts";
import {
  buildPageTransitionRefSnapshotInvalidation,
  extractLatestRefSnapshotStateFromBatchResults,
  extractRefSnapshotFromData,
  type SessionRefSnapshot,
  type SessionRefSnapshotInvalidation,
} from "../../../session-page-state.ts";
import { updateTraceOwnerState } from "../session-state.ts";
import type { BatchCommandStep, OverlayBlockerDiagnostic } from "../types.ts";
import type { BatchCloseFacts } from "./envelope.ts";
import { forgetSessionRouting, type OutputRun } from "./run-context.ts";

type BatchRefSnapshotState = ReturnType<typeof extractLatestRefSnapshotStateFromBatchResults>;

const FAILED_TRANSITION_INVALIDATION_REASON =
  "A failed eval/back/forward/reload/connect/state-load/tab command may still have changed the page, so the prior snapshot refs were invalidated. Run snapshot -i before using page-scoped refs.";

function withoutNamespaceEntries<T>(
  entries: ReadonlyMap<string, T>,
  namespace?: string,
): Map<string, T> {
  return new Map(
    [...entries].filter(([key]) => !isAgentBrowserSessionIdentityKeyInNamespace(key, namespace)),
  );
}

function deleteNamespaceEntries(
  entries: Set<string> | Map<string, unknown>,
  namespace?: string,
): void {
  for (const key of entries.keys()) {
    if (isAgentBrowserSessionIdentityKeyInNamespace(key, namespace)) entries.delete(key);
  }
}

function invalidateSessionSnapshots(run: OutputRun, sessionKey: string): void {
  run.input.snapshotRevisionStore.invalidateSession(
    run.plan.namespace,
    run.plan.sessionName ?? sessionKey,
  );
}

function commandChangesDocument(run: OutputRun, tabChanged: boolean): boolean {
  return (
    tabChanged ||
    isOpenNavigationCommand(run.command) ||
    isUnverifiedPageTransitionCommand(run.command, run.subcommand) ||
    isRecordPageTransitionCommand(run.prepared.commandTokens)
  );
}

export function advanceSnapshotIdentity(run: OutputRun): void {
  const { command, input, sessionStateKey } = run;
  if (!run.succeeded || !sessionStateKey || command === "snapshot") return;
  const identity = input.snapshotIdentityBySession.get(sessionStateKey) ?? {
    documentGeneration: 1,
    tabGeneration: 1,
  };
  const tabChanged = command === "tab" && run.subcommand !== "list";
  if (commandChangesDocument(run, tabChanged)) {
    input.snapshotIdentityBySession.set(sessionStateKey, {
      documentGeneration: identity.documentGeneration + 1,
      tabGeneration: tabChanged ? identity.tabGeneration + 1 : identity.tabGeneration,
    });
    invalidateSessionSnapshots(run, sessionStateKey);
  }
  if (command === "batch") {
    input.snapshotIdentityBySession.delete(sessionStateKey);
    invalidateSessionSnapshots(run, sessionStateKey);
  }
}

function forgetOwnedSessionsInNamespace(run: OutputRun, retainedSessionKey: string | undefined) {
  const { namespace } = run.plan;
  for (const [key, owner] of run.state.ownedManagedSessions) {
    if (!isAgentBrowserSessionIdentityKeyInNamespace(key, namespace) || key === retainedSessionKey)
      continue;
    run.state.closedManagedSessionNames.add(key);
    run.state.managedSessionRestoreState.clear(owner.sessionName, owner.namespace);
  }
}

function forgetNamespaceState(run: OutputRun, nestedBatchRemainsActive: boolean): void {
  const { input, state, tracked } = run;
  const { namespace } = run.plan;
  tracked.allowedDomainsBySession = withoutNamespaceEntries(
    tracked.allowedDomainsBySession,
    namespace,
  );
  tracked.networkRoutesBySession = withoutNamespaceEntries(
    tracked.networkRoutesBySession,
    namespace,
  );
  deleteNamespaceEntries(state.attachedSessionKeys, namespace);
  deleteNamespaceEntries(run.traceOwners, namespace);
  run.sessionPageState.clearNamespace(namespace);
  input.snapshotRevisionStore.invalidateNamespace(namespace);
  for (const key of input.snapshotIdentityBySession.keys()) {
    if (isAgentBrowserSessionIdentityKeyInNamespace(key, namespace))
      input.snapshotIdentityBySession.delete(key);
  }
  forgetOwnedSessionsInNamespace(run, nestedBatchRemainsActive ? run.sessionStateKey : undefined);
}

function forgetNestedClosedSession(run: OutputRun, sessionKey: string): void {
  forgetSessionRouting(run.tracked, sessionKey);
  run.sessionPageState.clearSession(sessionKey);
  run.input.snapshotIdentityBySession.delete(sessionKey);
  invalidateSessionSnapshots(run, sessionKey);
}

export function forgetClosedSessionState(
  run: OutputRun,
  batchClose: BatchCloseFacts,
  closeAllApplied: boolean,
): void {
  if (closeAllApplied) {
    forgetNamespaceState(run, batchClose.nestedBatchRemainsActive);
    return;
  }
  if (batchClose.nestedBatchClose && run.sessionStateKey)
    forgetNestedClosedSession(run, run.sessionStateKey);
}

function readBatchRowCommand(
  row: RuntimeRecord<RuntimeValue>,
  plannedStep: BatchCommandStep | undefined,
): string[] | undefined {
  return isRuntimeArray(row.command) &&
    row.command.every((token: RuntimeValue): token is string => hasRuntimeType(token, "string"))
    ? row.command
    : plannedStep;
}

function recordBatchTraceOwnership(
  run: OutputRun,
  rows: RuntimeValue[],
  batchCommandSteps: BatchCommandStep[],
): void {
  for (const [index, row] of rows.entries()) {
    if (!isRecord(row)) continue;
    const rowCommand = readBatchRowCommand(row, batchCommandSteps[index]);
    if (!rowCommand) continue;
    const [command, subcommand] = extractUpstreamCommandTokens(rowCommand);
    updateTraceOwnerState({
      command,
      sessionName: run.sessionStateKey,
      subcommand,
      succeeded: row.success === true,
      traceOwners: run.traceOwners,
    });
  }
}

export function recordTraceOwnership(run: OutputRun, batchCommandSteps: BatchCommandStep[]): void {
  const data = run.envelope?.data;
  if (run.command === "batch" && isRuntimeArray(data)) {
    recordBatchTraceOwnership(run, data, batchCommandSteps);
    return;
  }
  updateTraceOwnerState({
    command: run.command,
    sessionName: run.sessionStateKey,
    subcommand: run.subcommand,
    succeeded: run.succeeded,
    traceOwners: run.traceOwners,
  });
}

export interface RefSnapshotInputs {
  batchCloseFacts: BatchCloseFacts;
  batchRefSnapshotState: BatchRefSnapshotState | undefined;
  failedTransitionReverification: boolean;
  overlayBlockerDiagnostic: OverlayBlockerDiagnostic | undefined;
  resultingPageState: { pageTargetMayHaveChanged: boolean; pageUrlUnknown: boolean };
}

export function readBatchRefSnapshotState(run: OutputRun): BatchRefSnapshotState | undefined {
  return run.command === "batch"
    ? extractLatestRefSnapshotStateFromBatchResults(run.envelope?.data)
    : undefined;
}

function forgetClosedSession(run: OutputRun, sessionKey: string): void {
  run.state.attachedSessionKeys.delete(sessionKey);
  forgetSessionRouting(run.tracked, sessionKey);
  run.sessionPageState.clearSession(sessionKey);
  run.state.closedManagedSessionNames.add(sessionKey);
}

function resolvePageTransitionInvalidation(
  run: OutputRun,
  inputs: RefSnapshotInputs,
): SessionRefSnapshotInvalidation | undefined {
  const plannedBatchRecordSwap =
    !Array.isArray(run.envelope?.data) &&
    inputs.batchCloseFacts.batchCommandSteps.some((step) => isRecordPageTransitionCommand(step));
  if (
    run.processResult.agentBrowserStarted &&
    (isRecordPageTransitionCommand(run.prepared.commandTokens) || plannedBatchRecordSwap)
  )
    return buildPageTransitionRefSnapshotInvalidation();
  if (inputs.failedTransitionReverification)
    return buildPageTransitionRefSnapshotInvalidation(FAILED_TRANSITION_INVALIDATION_REASON);
  return inputs.batchRefSnapshotState?.invalidation?.reason === "page-transition"
    ? inputs.batchRefSnapshotState.invalidation
    : undefined;
}

function recordSessionTabTarget(
  run: OutputRun,
  sessionKey: string,
  resultingPageState: RefSnapshotInputs["resultingPageState"],
): void {
  const update = run.input.sessionPageStateUpdate;
  if (run.currentSessionTabTarget) {
    const tabUpdate = run.sessionPageState.applyTabTarget({
      sessionName: sessionKey,
      target: run.currentSessionTabTarget,
      update,
    });
    if (!tabUpdate.applied && run.succeeded) run.sessionPageState.markPinning(sessionKey, "drift");
    return;
  }
  if (
    run.processResult.agentBrowserStarted &&
    (resultingPageState.pageUrlUnknown || resultingPageState.pageTargetMayHaveChanged)
  )
    run.sessionPageState.markTabTargetUnknown({ sessionName: sessionKey, update });
}

function resolveResultRefSnapshot(
  run: OutputRun,
  inputs: RefSnapshotInputs,
): SessionRefSnapshot | undefined {
  if (run.command === "batch") return inputs.batchRefSnapshotState?.snapshot;
  if (!run.succeeded) return undefined;
  if (run.command === "snapshot") return extractRefSnapshotFromData(run.envelope?.data);
  return (
    run.prepared.resolvedSemanticActionRefSnapshot ?? inputs.overlayBlockerDiagnostic?.snapshot
  );
}

function applyRefSnapshotUpdate(
  run: OutputRun,
  refUpdate: {
    refSnapshot?: SessionRefSnapshot;
    refSnapshotInvalidation?: SessionRefSnapshotInvalidation;
  },
): void {
  run.currentRefSnapshot = refUpdate.refSnapshot;
  run.currentRefSnapshotInvalidation = refUpdate.refSnapshotInvalidation;
}

function recordSessionRefSnapshot(
  run: OutputRun,
  sessionKey: string,
  inputs: RefSnapshotInputs,
  pageTransitionInvalidation: SessionRefSnapshotInvalidation | undefined,
): void {
  const update = run.input.sessionPageStateUpdate;
  const refSnapshot = resolveResultRefSnapshot(run, inputs);
  if (refSnapshot) {
    applyRefSnapshotUpdate(
      run,
      run.sessionPageState.applyRefSnapshot({
        fallbackTarget: run.currentSessionTabTarget,
        sessionName: sessionKey,
        snapshot: refSnapshot,
        update,
      }),
    );
    return;
  }
  if (pageTransitionInvalidation) {
    applyRefSnapshotUpdate(
      run,
      run.sessionPageState.applyRefSnapshotInvalidation({
        invalidation: pageTransitionInvalidation,
        sessionName: sessionKey,
        update,
      }),
    );
    return;
  }
  applyRefSnapshotUpdate(run, run.sessionPageState.get(sessionKey));
}

export function recordSessionPageState(run: OutputRun, inputs: RefSnapshotInputs): void {
  const sessionKey = run.sessionStateKey;
  if (!sessionKey) return;
  const sessionClosed =
    (isCloseCommand(run.command) && run.succeeded) || inputs.batchCloseFacts.nestedBatchClosed;
  if (sessionClosed) {
    forgetClosedSession(run, sessionKey);
    return;
  }
  const pageTransitionInvalidation = resolvePageTransitionInvalidation(run, inputs);
  recordSessionTabTarget(run, sessionKey, inputs.resultingPageState);
  recordSessionRefSnapshot(run, sessionKey, inputs, pageTransitionInvalidation);
}
