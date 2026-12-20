import type { Backend, CandidateRecord, FrozenSnapshot, ReasonCode } from "../contract.ts";
import { type CommittedCandidate } from "../adoption.ts";
import { parseRecord, revalidateIdentity, scopesStrictlyEqual } from "../candidate-record.ts";
import { isCanonicalSnapshot } from "../snapshot.ts";
import { isOutstanding } from "../state-machine.ts";
import type { Candidate, CoordinatorState, SnapshotContext } from "./types.ts";
import { entriesThrough, isRefused, newCandidate, projectedEntriesThrough } from "./preparation.ts";
import {
  active,
  backendEnabled,
  bindSnapshot,
  captureContext,
  finish,
  frozenCopy,
  ownerCurrent,
  validate,
} from "./state.ts";
import { findCommit, installCommitted } from "./arbitration.ts";

type RecoveryStep = "next" | "recovered" | "refused";

interface RecoveryContext {
  readonly state: CoordinatorState;
  readonly record: CandidateRecord;
  readonly backend: Backend;
  readonly captured: SnapshotContext;
  readonly committed: CommittedCandidate | undefined;
}

function recordedPriorCheckpoint(
  record: CandidateRecord,
): { readonly id: string; readonly version: number } | null {
  const { priorCheckpointId, priorCheckpointVersion } = record.identity;
  return priorCheckpointId !== null && priorCheckpointVersion !== null
    ? { id: priorCheckpointId, version: priorCheckpointVersion }
    : null;
}

function discardRecord(state: CoordinatorState, record: CandidateRecord, reason: ReasonCode): void {
  const stale = newCandidate(state, record.candidateId, record.backendId, "recovery");
  state.candidate = stale;
  finish(state, stale, "discarded-stale", reason);
}

function recoveryContext(
  state: CoordinatorState,
  record: CandidateRecord,
): RecoveryContext | "next" | "refused" {
  const backend = state.deps.backends.get(record.backendId);
  const captured = captureContext(state, record.backendId);
  const committed = findCommit(state, record.candidateId, record.identity.prefixFingerprint);
  if (!ownerCurrent(state)) return "refused";
  if (committed && captured.latestCheckpoint?.id !== committed.id) {
    discardRecord(state, record, "checkpoint-changed");
    return "next";
  }
  const comparison = committed
    ? { ...captured, latestCheckpoint: recordedPriorCheckpoint(record) }
    : captured;
  const reason = revalidateIdentity(record.identity, comparison, { acceptEarlierGeneration: true });
  if (reason || !backend || !backendEnabled(state, record.backendId)) {
    discardRecord(state, record, reason ?? "unsupported");
    return "next";
  }
  return { state, record, backend, captured, committed };
}

function matchesRecord(
  state: CoordinatorState,
  record: CandidateRecord,
  selected: FrozenSnapshot,
): boolean {
  const { identity } = record;
  return (
    isCanonicalSnapshot(selected) &&
    selected.prefixFingerprint === identity.prefixFingerprint &&
    selected.priorCheckpointId === identity.priorCheckpointId &&
    selected.priorCheckpointVersion === identity.priorCheckpointVersion &&
    selected.ownerKey === identity.ownerKey &&
    selected.ownerGeneration === state.ownerGeneration &&
    scopesStrictlyEqual(selected.providerScope, identity.providerScope)
  );
}

function recoverySnapshot(context: RecoveryContext): FrozenSnapshot | undefined {
  const { state, record, captured } = context;
  const entries = entriesThrough(captured.entries, record.identity.cutEntryId);
  const selected = state.deps.freezeSnapshot({
    ...captured,
    entries,
    recoveryRecord: record,
    recoveryEntries: captured.entries,
  });
  if (isRefused(selected) || selected.cutEntryId !== record.identity.cutEntryId) return undefined;
  if (matchesRecord(state, record, selected)) return selected;
  return frozenCopy({
    ...selected,
    ...record.identity,
    ownerGeneration: state.ownerGeneration,
    entries: projectedEntriesThrough(captured.entries, record.identity.cutEntryId),
  });
}

function recoveredCandidate(context: RecoveryContext): Candidate {
  const { state, record } = context;
  const current = newCandidate(
    state,
    record.candidateId,
    record.backendId,
    "recovery",
    record.customInstructions,
  );
  state.candidate = current;
  current.branchKey = state.deps.port.getBranchKey();
  return current;
}

function restoreCheckpoint(context: RecoveryContext, current: Candidate): void {
  current.machine.transition("preparing");
  current.checkpoint = context.record.checkpoint;
  current.machine.transition("ready", "recovered");
  current.preparedAt = context.state.clock.now();
}

async function recoverCommitted(
  context: RecoveryContext,
  committed: CommittedCandidate,
): Promise<RecoveryStep> {
  const { state } = context;
  const current = recoveredCandidate(context);
  restoreCheckpoint(context, current);
  current.machine.transition("adopting", "recovered");
  await installCommitted(state, current, committed, committed.fingerprint);
  if (!ownerCurrent(state)) return "refused";
  return current.machine.state === "installed" ? "recovered" : "refused";
}

async function recoverUncommitted(context: RecoveryContext): Promise<RecoveryStep> {
  const { state, record } = context;
  const snapshot = recoverySnapshot(context);
  if (!snapshot) {
    discardRecord(state, record, "no-legal-cut");
    return "next";
  }
  const current = recoveredCandidate(context);
  bindSnapshot(current, snapshot);
  const capability = await context.backend.capability(snapshot.providerScope);
  if (!active(state, current) || !validate(state, current)) return "refused";
  if (!capability.supported) {
    finish(state, current, "discarded-stale", capability.reason);
    return "next";
  }
  const legality = context.backend.isLegalCut(snapshot);
  if (!legality.legal) {
    finish(state, current, "discarded-stale", legality.reason);
    return "next";
  }
  restoreCheckpoint(context, current);
  return "recovered";
}

async function recoverRecord(
  state: CoordinatorState,
  record: CandidateRecord,
): Promise<RecoveryStep> {
  const context = recoveryContext(state, record);
  if (context === "next" || context === "refused") return context;
  return context.committed
    ? recoverCommitted(context, context.committed)
    : recoverUncommitted(context);
}

function recoveryOpen(state: CoordinatorState): boolean {
  return ownerCurrent(state) && state.enabled;
}

export async function recoverNewestFirst(
  state: CoordinatorState,
  records: readonly unknown[],
): Promise<boolean> {
  if (!recoveryOpen(state) || (state.candidate && isOutstanding(state.candidate.machine.state)))
    return false;
  for (const value of records.toReversed()) {
    if (!recoveryOpen(state)) return false;
    const record = parseRecord(value);
    if (!record) continue;
    const step = await recoverRecord(state, record);
    if (step !== "next") return step === "recovered";
  }
  return false;
}
