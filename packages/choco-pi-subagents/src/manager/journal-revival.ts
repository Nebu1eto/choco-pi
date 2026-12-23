import { isAdmissionOpen } from "@choco-pi/shared/stop-control";
import {
  buildInterruptionPrompt,
  CAPPED_REVIVAL_ERROR,
  isJournalAgentSnapshot,
  startupDisposition,
  type InterruptedChildRun,
  type JournalAgentSnapshot,
} from "../revival-journal.ts";
import { releaseSessionFile } from "../session-file-ownership.ts";
import { hydrateDormant, putDormant } from "./revival-journal.ts";
import { prepareRevival } from "./revival-prepare.ts";
import {
  USAGE_LIMIT_RESUME_PROMPT,
  type ManagerState,
  type PrepareOutcome,
  type PreparedRevival,
  type RevivalContext,
  type RevivalReport,
  type RevivalReportKind,
  type RevivalSnapshot,
} from "./contracts.ts";
import {
  isResumableAfterStop,
  journalRevivalFailure,
  startPreparedRevival,
} from "./suspend-revival.ts";

interface Candidate {
  snapshot: JournalAgentSnapshot;
  mode: "revive" | "rearm";
  clean: boolean | undefined;
  revivals: number;
}

interface RevivalPass {
  mgr: ManagerState;
  context: RevivalContext;
  reports: RevivalReport[];
  isCurrent: () => boolean;
  prepared: Map<string, PreparedRevival>;
  resumedFromStop: Set<string>;
}

export async function reviveFromJournal(
  mgr: ManagerState,
  snapshots: Iterable<RevivalSnapshot>,
  context: RevivalContext,
  options?: { stoppedEpoch?: number },
): Promise<RevivalReport[]> {
  const sink = mgr.journalSink;
  const epoch = mgr.revivalEpoch;
  const pass: RevivalPass = {
    mgr,
    context,
    reports: [],
    isCurrent: () => !mgr.disposed && mgr.revivalEpoch === epoch && mgr.journalSink === sink,
    prepared: new Map(),
    resumedFromStop: new Set(),
  };
  const inputs = [...snapshots].filter((input) => isJournalAgentSnapshot(input.agent));
  if (sink === undefined || mgr.disposed) {
    reportInactiveJournal(pass, inputs);
    return pass.reports;
  }
  const candidates = selectCandidates(pass, inputs, options?.stoppedEpoch);
  for (const candidate of candidates) mgr.revivalReservations.add(candidate.snapshot.id);
  try {
    await prepareCandidates(pass, candidates);
    if (!pass.isCurrent()) {
      cancelPreparedRevivals(pass);
      return pass.reports;
    }
    if (!isAdmissionOpen(sink.rootSessionId)) {
      for (const item of pass.prepared.values()) releasePrepared(pass, item);
      return pass.reports;
    }
    startPreparedRevivals(pass);
    return pass.reports;
  } finally {
    for (const candidate of candidates) mgr.revivalReservations.delete(candidate.snapshot.id);
  }
}

function reportRevival(
  pass: RevivalPass,
  kind: RevivalReportKind,
  snapshot: JournalAgentSnapshot,
  message: string,
): void {
  const entry: RevivalReport = {
    kind,
    agentId: snapshot.id,
    handle: snapshot.handle,
    description: snapshot.description,
    parentAgentId: snapshot.parentAgentId,
    message,
  };
  pass.reports.push(entry);
  try {
    pass.context.onRevivalReport?.(entry);
  } catch {}
}

function reportInactiveJournal(pass: RevivalPass, inputs: RevivalSnapshot[]): void {
  for (const input of inputs) {
    if (startupDisposition(input).kind === "dormant") continue;
    reportRevival(
      pass,
      "skipped",
      input.agent,
      "No journal is active for this session; not revived.",
    );
  }
}

function resumesAfterStop(snapshot: JournalAgentSnapshot, stoppedEpoch: number | undefined) {
  return (
    stoppedEpoch !== undefined &&
    snapshot.stoppedEpoch === stoppedEpoch &&
    isResumableAfterStop(snapshot)
  );
}

function selectCandidates(
  pass: RevivalPass,
  inputs: RevivalSnapshot[],
  stoppedEpoch: number | undefined,
): Candidate[] {
  const { mgr } = pass;
  const dormant: JournalAgentSnapshot[] = [];
  const candidates: Candidate[] = [];
  for (const input of inputs) {
    const snapshot = input.agent;
    if (mgr.agents.has(snapshot.id) || mgr.revivalReservations.has(snapshot.id)) continue;
    if (resumesAfterStop(snapshot, stoppedEpoch)) {
      pass.resumedFromStop.add(snapshot.id);
      candidates.push({ snapshot, mode: "revive", clean: true, revivals: 0 });
      continue;
    }
    const candidate = startupCandidate(pass, input, dormant);
    if (candidate !== undefined) candidates.push(candidate);
  }
  hydrateDormant(mgr, dormant);
  return candidates;
}

function startupCandidate(
  pass: RevivalPass,
  input: RevivalSnapshot,
  dormant: JournalAgentSnapshot[],
): Candidate | undefined {
  const snapshot = input.agent;
  const disposition = startupDisposition(input);
  if (disposition.kind === "dormant") {
    dormant.push(snapshot);
    return undefined;
  }
  if (disposition.kind === "capped") {
    journalRevivalFailure(pass.mgr, snapshot, CAPPED_REVIVAL_ERROR);
    reportRevival(
      pass,
      "capped",
      snapshot,
      `Not revived: its run ended unexpectedly ${disposition.revivals + 1} times in a row. Resume it explicitly to continue.`,
    );
    return undefined;
  }
  if (disposition.kind === "revive") {
    return {
      snapshot,
      mode: "revive",
      clean: disposition.clean,
      revivals: disposition.revivals,
    };
  }
  return { snapshot, mode: "rearm", clean: true, revivals: snapshot.revivals };
}

async function prepareCandidates(pass: RevivalPass, candidates: Candidate[]): Promise<void> {
  const depths = [...new Set(candidates.map((c) => c.snapshot.depth))].sort((a, b) => a - b);
  for (const depth of depths) {
    const level = candidates.filter((candidate) => candidate.snapshot.depth === depth);
    const outcomes = await Promise.all(level.map((candidate) => prepareCandidate(pass, candidate)));
    for (const [candidate, outcome] of outcomes) recordPrepareOutcome(pass, candidate, outcome);
  }
}

function absentParentOf(pass: RevivalPass, snapshot: JournalAgentSnapshot): string | undefined {
  const parentId = snapshot.parentAgentId;
  if (parentId === undefined || pass.prepared.has(parentId) || pass.mgr.agents.has(parentId)) {
    return undefined;
  }
  return parentId;
}

async function prepareCandidate(
  pass: RevivalPass,
  candidate: Candidate,
): Promise<[Candidate, PrepareOutcome]> {
  const absentParent = absentParentOf(pass, candidate.snapshot);
  if (absentParent !== undefined) {
    return [
      candidate,
      {
        kind: "failed",
        reason: `Not revived: its parent agent ${absentParent} is not being revived.`,
        journal: false,
      },
    ];
  }
  const outcome = await prepareRevival(
    pass.mgr,
    candidate.snapshot,
    candidate.mode,
    candidate.clean,
    candidate.revivals,
    pass.context,
    pass.isCurrent,
  );
  return [candidate, outcome];
}

function recordPrepareOutcome(
  pass: RevivalPass,
  candidate: Candidate,
  outcome: PrepareOutcome,
): void {
  const { mgr } = pass;
  const snapshot = candidate.snapshot;
  if (outcome.kind === "ok") {
    pass.prepared.set(snapshot.id, outcome.prepared);
    return;
  }
  if (outcome.kind === "stale") {
    putDormant(mgr, snapshot);
    return;
  }
  if (outcome.journal) {
    journalRevivalFailure(mgr, snapshot, outcome.reason);
    reportRevival(pass, "failed", snapshot, outcome.reason);
    return;
  }
  putDormant(mgr, snapshot);
  const parentSkip =
    absentParentOf(pass, snapshot) !== undefined &&
    outcome.reason.startsWith("Not revived: its parent");
  reportRevival(pass, parentSkip ? "skipped" : "failed", snapshot, outcome.reason);
}

function releasePrepared(pass: RevivalPass, item: PreparedRevival): void {
  if (item.claim !== undefined && pass.mgr.sessionClaims.get(item.snapshot.id) !== item.claim) {
    releaseSessionFile(item.claim.file, item.claim.token);
  }
}

function cancelPreparedRevivals(pass: RevivalPass): void {
  for (const item of pass.prepared.values()) {
    releasePrepared(pass, item);
    putDormant(pass.mgr, item.snapshot);
    reportRevival(
      pass,
      "skipped",
      item.snapshot,
      "Revival cancelled: the session changed or shut down.",
    );
  }
}

function startPreparedRevivals(pass: RevivalPass): void {
  const ordered = [...pass.prepared.values()].sort((a, b) => a.snapshot.depth - b.snapshot.depth);
  for (const item of ordered) startOrderedRevival(pass, item, ordered);
}

function startOrderedRevival(
  pass: RevivalPass,
  item: PreparedRevival,
  ordered: PreparedRevival[],
): void {
  const { mgr } = pass;
  const snapshot = item.snapshot;
  const parentId = snapshot.parentAgentId;
  if (parentId !== undefined && !mgr.agents.has(parentId)) {
    releasePrepared(pass, item);
    putDormant(mgr, snapshot);
    reportRevival(
      pass,
      "skipped",
      snapshot,
      `Not revived: its parent agent ${parentId} did not start.`,
    );
    return;
  }
  const prompt = revivalPrompt(pass, item, ordered);
  try {
    startPreparedRevival(mgr, item, pass.context, prompt);
  } catch (err) {
    releasePrepared(pass, item);
    const reason = err instanceof Error ? err.message : String(err);
    journalRevivalFailure(mgr, snapshot, reason);
    reportRevival(pass, "failed", snapshot, reason);
    return;
  }
  reportStartedRevival(pass, item);
}

function interruptedChildrenOf(
  item: PreparedRevival,
  ordered: PreparedRevival[],
): InterruptedChildRun[] {
  return ordered
    .filter((other) => other.snapshot.parentAgentId === item.snapshot.id)
    .map((other) => ({
      id: other.snapshot.id,
      handle: other.snapshot.handle,
      description: other.snapshot.description,
    }));
}

function revivalPrompt(pass: RevivalPass, item: PreparedRevival, ordered: PreparedRevival[]) {
  if (item.mode === "rearm") return USAGE_LIMIT_RESUME_PROMPT;
  if (item.claim === undefined) return item.freshPrompt ?? "";
  const snapshot = item.snapshot;
  return buildInterruptionPrompt({
    unclean: item.clean === undefined ? undefined : !item.clean,
    steers: item.steers,
    children: interruptedChildrenOf(item, ordered),
    interruptedReplyRequestId: snapshot.interruptedReplyRequestId,
    cause: pass.resumedFromStop.has(snapshot.id) ? "stop" : "restart",
  });
}

function reportStartedRevival(pass: RevivalPass, item: PreparedRevival): void {
  const snapshot = item.snapshot;
  if (item.mode === "rearm") {
    reportRevival(
      pass,
      "rearmed",
      snapshot,
      "Waiting for the provider usage window to reset again; it continues automatically.",
    );
    return;
  }
  const uncleanNote = item.clean === false ? ` (unclean exit, revival ${item.revivals} of 2)` : "";
  const how =
    item.claim === undefined
      ? "restarts from its original prompt"
      : `continues from its saved session${uncleanNote}`;
  reportRevival(
    pass,
    "revived",
    snapshot,
    pass.resumedFromStop.has(snapshot.id) ? `Resumed after /stop: ${how}.` : `Revived: ${how}.`,
  );
}
