import { randomUUID } from "node:crypto";
import { mkdir, watch } from "node:fs/promises";
import { registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  BRIDGE_VERSION,
  HEARTBEAT_INTERVAL_MS,
  publishLiveState,
  removeOwnedLiveState,
  type LiveSessionState,
} from "../../../../packages/choco-pi-editor-context/src/live-session-client.ts";
import type { RuntimeValue } from "../runtime-values.ts";
import { onStopReopen } from "../stop-control.ts";
import { createMailboxController, type MailboxController } from "./mailbox.ts";
import {
  errorMessage,
  MAILBOX_FALLBACK_INTERVAL_MS,
  mailboxPath,
  type DeliveryStage,
  type Lifecycle,
  type LiveSessionBridgeDependencies,
} from "./types.ts";

const liveSessionBridgeDefaults: LiveSessionBridgeDependencies = {
  mailboxPath,
  publishLiveState,
  removeOwnedLiveState,
  watchMailbox: async (directory, signal, onJsonFile) => {
    for await (const event of watch(directory, { persistent: false, signal })) {
      if (event.filename?.endsWith(".json")) onJsonFile();
    }
  },
};

type BridgeState = {
  generation: number;
  current: Lifecycle | undefined;
  publicationTail: Promise<void>;
};

type BridgeCore = {
  dependencies: LiveSessionBridgeDependencies;
  ownerId: string;
  state: BridgeState;
  mailbox: MailboxController;
};

type SessionContext = Lifecycle["ctx"];

function serializePublication(state: BridgeState, operation: () => Promise<void>): Promise<void> {
  const result = state.publicationTail.then(operation);
  state.publicationTail = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function isCurrentIn(state: BridgeState, lifecycle: Lifecycle): boolean {
  return (
    state.current === lifecycle &&
    lifecycle.generation === state.generation &&
    !lifecycle.abortController.signal.aborted
  );
}

function reportInBackground(
  core: BridgeCore,
  lifecycle: Lifecycle,
  stage: DeliveryStage,
  work: Promise<void>,
): void {
  void work.catch((cause: unknown) => {
    core.mailbox.reportDeliveryError(lifecycle, stage, cause);
  });
}

function liveStateOf(
  core: BridgeCore,
  lifecycle: Lifecycle,
  sessionFile: string,
): LiveSessionState {
  const { model } = lifecycle.ctx;
  return {
    version: BRIDGE_VERSION,
    sessionId: lifecycle.sessionId,
    sessionFile,
    cwd: lifecycle.cwd,
    pid: process.pid,
    ownerId: core.ownerId,
    status: lifecycle.desiredStatus,
    model: model ? `${model.provider}/${model.id}` : undefined,
    effort: lifecycle.ctx.thinkingLevel,
    updatedAt: new Date().toISOString(),
  };
}

async function publish(
  core: BridgeCore,
  lifecycle: Lifecycle,
  status?: Lifecycle["desiredStatus"],
): Promise<void> {
  const { state } = core;
  if (!isCurrentIn(state, lifecycle)) return;
  if (status) lifecycle.desiredStatus = status;
  await serializePublication(state, async () => {
    if (!isCurrentIn(state, lifecycle)) return;
    const sessionFile = lifecycle.ctx.sessionManager.getSessionFile();
    if (!sessionFile) return;
    const liveState = liveStateOf(core, lifecycle, sessionFile);
    if (!isCurrentIn(state, lifecycle)) return;
    await core.dependencies.publishLiveState(liveState);
  });
}

function releaseLifecycleResources(lifecycle: Lifecycle): void {
  const unregister = lifecycle.unregisterResourceCleanup;
  lifecycle.unregisterResourceCleanup = undefined;
  unregister?.();
  lifecycle.abortController.abort();
  lifecycle.unsubscribeStopReopen?.();
  lifecycle.unsubscribeStopReopen = undefined;
  lifecycle.admission?.release();
  lifecycle.admission = undefined;
  if (lifecycle.heartbeatTimer) clearInterval(lifecycle.heartbeatTimer);
  if (lifecycle.mailboxTimer) clearInterval(lifecycle.mailboxTimer);
}

function invalidate(state: BridgeState): Lifecycle | undefined {
  const previous = state.current;
  state.generation += 1;
  state.current = undefined;
  if (!previous) return undefined;
  releaseLifecycleResources(previous);
  return previous;
}

function removeLifecycleState(core: BridgeCore, lifecycle: Lifecycle): Promise<void> {
  return serializePublication(core.state, () =>
    core.dependencies.removeOwnedLiveState(lifecycle.sessionId, core.ownerId),
  );
}

function cleanupLifecycle(core: BridgeCore, lifecycle: Lifecycle): Promise<void> {
  if (core.state.current === lifecycle) invalidate(core.state);
  return removeLifecycleState(core, lifecycle);
}

function reportCleanupFailure(error: RuntimeValue): void {
  process.emitWarning(`Session bridge cleanup failed: ${errorMessage(error)}`);
}

function newLifecycle(state: BridgeState, ctx: SessionContext): Lifecycle {
  return {
    generation: state.generation,
    ctx,
    sessionId: ctx.sessionManager.getSessionId(),
    cwd: ctx.cwd,
    abortController: new AbortController(),
    desiredStatus: ctx.isIdle() ? "idle" : "busy",
    mailboxRunning: false,
    mailboxPending: false,
    mailboxRetryAt: 0,
    recoverClaimedMessages: true,
    submitted: new Map(),
    held: new Map(),
  };
}

function subscribeLifecycle(core: BridgeCore, lifecycle: Lifecycle): void {
  lifecycle.unsubscribeStopReopen = onStopReopen((rootSessionId) => {
    if (rootSessionId !== lifecycle.sessionId || !isCurrentIn(core.state, lifecycle)) return;
    reportInBackground(core, lifecycle, "drain", core.mailbox.releaseHeldMessages(lifecycle));
  });
  lifecycle.unregisterResourceCleanup = registerSessionResourceCleanup((cleanupSessionId) => {
    if (cleanupSessionId !== undefined && cleanupSessionId !== lifecycle.sessionId) return;
    void cleanupLifecycle(core, lifecycle).catch(reportCleanupFailure);
  });
}

function startMailboxTimers(core: BridgeCore, lifecycle: Lifecycle): void {
  lifecycle.heartbeatTimer = setInterval(() => {
    reportInBackground(core, lifecycle, "heartbeat", publish(core, lifecycle));
  }, HEARTBEAT_INTERVAL_MS);
  lifecycle.mailboxTimer = setInterval(() => {
    reportInBackground(core, lifecycle, "drain", core.mailbox.drainMailbox(lifecycle));
  }, MAILBOX_FALLBACK_INTERVAL_MS);
  lifecycle.heartbeatTimer.unref();
  lifecycle.mailboxTimer.unref();
}

async function startSession(core: BridgeCore, ctx: SessionContext): Promise<void> {
  const { state, mailbox } = core;
  const previous = invalidate(state);
  const lifecycle = newLifecycle(state, ctx);
  state.current = lifecycle;
  subscribeLifecycle(core, lifecycle);
  if (previous) {
    await removeLifecycleState(core, previous);
    if (!isCurrentIn(state, lifecycle)) return;
  }
  const directory = core.dependencies.mailboxPath(lifecycle.sessionId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!isCurrentIn(state, lifecycle)) return;
  startMailboxTimers(core, lifecycle);
  reportInBackground(core, lifecycle, "watch", mailbox.watchMailbox(lifecycle, directory));
  await publish(core, lifecycle);
  if (isCurrentIn(state, lifecycle)) {
    reportInBackground(core, lifecycle, "drain", mailbox.drainMailbox(lifecycle));
  }
}

function ownedLifecycle(core: BridgeCore, ctx: SessionContext): Lifecycle | undefined {
  const lifecycle = core.state.current;
  if (!lifecycle || ctx.sessionManager.getSessionId() !== lifecycle.sessionId) return undefined;
  return lifecycle;
}

async function agentStarted(core: BridgeCore, ctx: SessionContext): Promise<void> {
  const lifecycle = ownedLifecycle(core, ctx);
  if (!lifecycle) return;
  const admission = lifecycle.admission;
  lifecycle.admission = undefined;
  admission?.release();
  await publish(core, lifecycle, "busy");
  if (isCurrentIn(core.state, lifecycle)) await core.mailbox.reconcileSubmitted(lifecycle);
}

async function agentSettled(core: BridgeCore, ctx: SessionContext): Promise<void> {
  const lifecycle = ownedLifecycle(core, ctx);
  if (!lifecycle) return;
  await publish(core, lifecycle, "idle");
  if (!isCurrentIn(core.state, lifecycle)) return;
  await core.mailbox.reconcileSubmitted(lifecycle);
  reportInBackground(core, lifecycle, "drain", core.mailbox.drainMailbox(lifecycle));
}

export function installLiveSessionBridge(
  pi: ExtensionAPI,
  dependencies: LiveSessionBridgeDependencies = liveSessionBridgeDefaults,
): void {
  const ownerId = randomUUID();
  const state: BridgeState = {
    generation: 0,
    current: undefined,
    publicationTail: Promise.resolve(),
  };
  const mailbox = createMailboxController(pi, ownerId, dependencies, (lifecycle) =>
    isCurrentIn(state, lifecycle),
  );
  const core: BridgeCore = { dependencies, ownerId, state, mailbox };
  pi.on("session_start", (_event, ctx) => startSession(core, ctx));
  pi.on("agent_start", (_event, ctx) => agentStarted(core, ctx));
  pi.on("agent_settled", (_event, ctx) => agentSettled(core, ctx));
  pi.on("session_shutdown", async () => {
    const lifecycle = invalidate(state);
    if (!lifecycle) return;
    await removeLifecycleState(core, lifecycle);
  });
}
