import { randomUUID } from "node:crypto";
import {
  classifyMessageDelivery,
  ROOT_AGENT_PATH,
  type ReplyResolution,
  type ReplyWaitOutcome,
  type ReplyWaitRequest,
  type ReplyWaitResult,
} from "../messaging.ts";
import type { AgentRecord } from "../types.ts";
import type { ManagerState, PendingReply, ReplyResumeEntry, RunSlot } from "./contracts.ts";
import { occupiesPoolSlot, transition } from "./state.ts";
import { drainQueue } from "./admission-queue.ts";

function labelOf(mgr: ManagerState, id: string): string {
  if (id === ROOT_AGENT_PATH) return id;
  const record = mgr.agents.get(id);
  return record?.alias ?? record?.handle ?? id;
}

function isCurrentRun(mgr: ManagerState, record: AgentRecord, generation: number): boolean {
  return (
    !mgr.disposed &&
    mgr.agents.get(record.id) === record &&
    (record.resultGeneration ?? 1) === generation
  );
}

export function findWaitCycle(
  mgr: ManagerState,
  requesterId: string,
  responderId: string,
): string[] | undefined {
  const path = [requesterId, responderId];
  const visited = new Set(path);
  let current = responderId;
  while (true) {
    const waiter = mgr.activeWaitByRequester.get(current);
    if (waiter === undefined) return undefined;
    const next = waiter.responderId;
    if (next === requesterId) return [...path, requesterId];
    if (visited.has(next)) return undefined;
    visited.add(next);
    path.push(next);
    current = next;
  }
}

function requesterRejection(mgr: ManagerState, record: AgentRecord): string | undefined {
  const generation = record.resultGeneration ?? 1;
  if (
    record.cancellation?.generation === generation ||
    record.abortController?.signal.aborted === true ||
    record.terminalResultGeneration === generation
  ) {
    return "Calling agent is cancelling or already settled; it cannot wait for a reply.";
  }
  if (record.status !== "running" || record.session === undefined) {
    return `Calling agent is not running (status: ${record.status}); it cannot wait for a reply.`;
  }
  const active = mgr.activeWaitByRequester.get(record.id);
  if (active !== undefined) {
    return `Calling agent already waits on request ${active.requestId}; only one reply wait may be active.`;
  }
  return undefined;
}

function responderRejection(
  mgr: ManagerState,
  request: ReplyWaitRequest,
  record: AgentRecord,
): string | undefined {
  if (request.responderId === record.id) return "An agent cannot wait for a reply from itself.";
  if (request.responderId === ROOT_AGENT_PATH) return undefined;
  const responder = mgr.agents.get(request.responderId);
  if (responder === undefined || classifyMessageDelivery(responder) !== "running") {
    return `Agent ${request.responderAddress} is not running (status: ${responder?.status ?? "unknown"}); a reply wait needs a running recipient.`;
  }
  const cycle = findWaitCycle(mgr, record.id, request.responderId);
  if (cycle !== undefined) {
    return `Reply wait rejected: it would deadlock the wait cycle ${cycle.map((id) => labelOf(mgr, id)).join(" -> ")}.`;
  }
  return undefined;
}

export function replyWaitRejection(
  mgr: ManagerState,
  request: ReplyWaitRequest,
): string | undefined {
  if (mgr.disposed) return "The agent manager is shutting down; reply waits are unavailable.";
  const record = mgr.agents.get(request.requesterId);
  if (record === undefined) return `Calling agent not found: "${request.requesterId}".`;
  return requesterRejection(mgr, record) ?? responderRejection(mgr, request, record);
}

function reacquireSlot(
  mgr: ManagerState,
  record: AgentRecord,
  generation: number,
  slot: RunSlot,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (slot.retired || signal?.aborted === true || !isCurrentRun(mgr, record, generation)) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let finished = false;
    const finish = (): boolean => {
      if (finished) return false;
      finished = true;
      signal?.removeEventListener("abort", onAbort);
      mgr.replyResumeQueue = mgr.replyResumeQueue.filter((queued) => queued !== entry);
      resolve();
      return true;
    };
    const onAbort = () => {
      finish();
    };
    const entry: ReplyResumeEntry = {
      requesterId: record.id,
      grant: () => {
        const owned =
          !slot.retired &&
          mgr.runSlots.get(record.id) === slot &&
          signal?.aborted !== true &&
          isCurrentRun(mgr, record, generation);
        if (!finish() || !owned) return;
        slot.held = true;
        mgr.runningBackground++;
      },
      cancel: () => {
        finish();
      },
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    mgr.replyResumeQueue.push(entry);
    drainQueue(mgr);
  });
}

interface OpenReplyWait {
  requestId: string;
  generation: number;
  pending: PendingReply;
  settled: Promise<ReplyWaitOutcome>;
  releasedSlot: RunSlot | undefined;
  budget: ReturnType<ManagerState["runBudgets"]["get"]>;
  timer: ReturnType<typeof setTimeout>;
  signal: AbortSignal | undefined;
  onAbort: () => void;
}

interface PendingReplyHandle {
  pending: PendingReply;
  settled: Promise<ReplyWaitOutcome>;
}

function createPendingReply(
  record: AgentRecord,
  request: ReplyWaitRequest,
  requestId: string,
  generation: number,
): PendingReplyHandle {
  let resolveOutcome: (outcome: ReplyWaitOutcome) => void = () => undefined;
  const settled = new Promise<ReplyWaitOutcome>((resolve) => {
    resolveOutcome = resolve;
  });
  let done = false;
  const pending: PendingReply = {
    requestId,
    requesterId: record.id,
    responderId: request.responderId,
    responderAddress: request.responderAddress,
    generation,
    settle: (outcome) => {
      if (done) return false;
      done = true;
      resolveOutcome(outcome);
      return true;
    },
  };
  return { pending, settled };
}

function releaseSlotForWait(
  mgr: ManagerState,
  record: AgentRecord,
  generation: number,
): RunSlot | undefined {
  const slot = mgr.runSlots.get(record.id);
  if (slot?.generation !== generation || !slot.held || slot.retired) return undefined;
  if (!occupiesPoolSlot(record)) return undefined;
  slot.held = false;
  mgr.runningBackground--;
  return slot;
}

function openReplyWait(
  mgr: ManagerState,
  record: AgentRecord,
  request: ReplyWaitRequest,
): OpenReplyWait {
  const generation = record.resultGeneration ?? 1;
  const requestId = `req-${randomUUID().slice(0, 8)}`;
  const { pending, settled } = createPendingReply(record, request, requestId, generation);
  mgr.pendingReplies.set(requestId, pending);
  mgr.activeWaitByRequester.set(record.id, pending);
  transition(mgr, record, "waiting_for_reply");
  const releasedSlot = releaseSlotForWait(mgr, record, generation);
  const budget = mgr.runBudgets.get(record.id);
  budget?.enterExternalWait();
  const timer = setTimeout(() => pending.settle({ kind: "timeout", requestId }), request.timeoutMs);
  timer.unref?.();
  const signal = record.abortController?.signal;
  const onAbort = () => {
    pending.settle({
      kind: "cancelled",
      requestId,
      cause: record.cancellation?.cause ?? "aborted",
    });
  };
  if (signal?.aborted === true) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  if (releasedSlot !== undefined) drainQueue(mgr);
  return { requestId, generation, pending, settled, releasedSlot, budget, timer, signal, onAbort };
}

function deliverReplyRequest(
  pending: PendingReply,
  deliver: (requestId: string) => Promise<string | undefined>,
): void {
  const requestId = pending.requestId;
  void (async () => {
    try {
      const failure = await deliver(requestId);
      if (failure !== undefined) {
        pending.settle({ kind: "undeliverable", requestId, error: failure });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      pending.settle({ kind: "undeliverable", requestId, error: message });
    }
  })();
}

function closeReplyWait(mgr: ManagerState, record: AgentRecord, wait: OpenReplyWait): void {
  clearTimeout(wait.timer);
  wait.signal?.removeEventListener("abort", wait.onAbort);
  if (mgr.pendingReplies.get(wait.requestId) === wait.pending) {
    mgr.pendingReplies.delete(wait.requestId);
  }
  if (mgr.activeWaitByRequester.get(record.id) === wait.pending) {
    mgr.activeWaitByRequester.delete(record.id);
  }
}

export async function awaitReply(
  mgr: ManagerState,
  request: ReplyWaitRequest,
  deliver: (requestId: string) => Promise<string | undefined>,
): Promise<ReplyWaitResult> {
  const rejection = replyWaitRejection(mgr, request);
  const record = mgr.agents.get(request.requesterId);
  if (rejection !== undefined || record === undefined) {
    return { kind: "rejected", error: rejection ?? "Calling agent not found." };
  }
  const wait = openReplyWait(mgr, record, request);
  let outcome: ReplyWaitOutcome;
  try {
    try {
      deliverReplyRequest(wait.pending, deliver);
      outcome = await wait.settled;
    } finally {
      closeReplyWait(mgr, record, wait);
    }
    if (wait.releasedSlot !== undefined) {
      await reacquireSlot(mgr, record, wait.generation, wait.releasedSlot, wait.signal);
    }
  } finally {
    wait.budget?.leaveExternalWait();
  }
  if (isCurrentRun(mgr, record, wait.generation) && record.status === "waiting_for_reply") {
    transition(mgr, record, "running");
  }
  return outcome;
}

export function tryResolvePendingReply(
  mgr: ManagerState,
  resolution: ReplyResolution,
): string | undefined {
  const pending =
    resolution.replyTo === undefined
      ? mgr.activeWaitByRequester.get(resolution.requesterId)
      : mgr.pendingReplies.get(resolution.replyTo);
  if (
    pending === undefined ||
    pending.requesterId !== resolution.requesterId ||
    pending.responderId !== resolution.responderId
  ) {
    return undefined;
  }
  const accepted = pending.settle({
    kind: "replied",
    requestId: pending.requestId,
    from: resolution.responderIdentity,
    message: resolution.message,
  });
  return accepted ? pending.requestId : undefined;
}

export function settleReplyWaitsForAgent(mgr: ManagerState, id: string, status: string): void {
  for (const pending of mgr.pendingReplies.values()) {
    if (pending.requesterId === id) {
      pending.settle({ kind: "cancelled", requestId: pending.requestId, cause: status });
    } else if (pending.responderId === id) {
      pending.settle({ kind: "responder_ended", requestId: pending.requestId, status });
    }
  }
}

export function cancelAllReplyWaits(mgr: ManagerState, cause: string): void {
  for (const pending of mgr.pendingReplies.values()) {
    pending.settle({ kind: "cancelled", requestId: pending.requestId, cause });
  }
  for (const entry of mgr.replyResumeQueue) entry.cancel();
  mgr.replyResumeQueue = [];
}

export function drainReplyResumeQueue(mgr: ManagerState, limit: number): void {
  while (mgr.replyResumeQueue.length > 0 && mgr.runningBackground < limit) {
    const entry = mgr.replyResumeQueue.shift();
    entry?.grant();
  }
}
