import {
  ReviewRoundStore,
  defaultReviewRoundsDir,
  type ReviewTicket,
  type ReviewEntry,
  roundClassOf,
  stateUnavailableMessage,
} from "../review-rounds.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isAdmissionOpen, ADMISSION_CLOSED_MESSAGE } from "@choco-pi/shared/stop-control";
import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import { resolveSpawnType, resolveInternalSpawnType } from "../agent-types.ts";
import type { AgentRecord } from "../types.ts";
import type {
  ShellSectionProvider,
  ShellSectionRegistration,
} from "../ui/shell-section-contract.ts";
import { inChildSessionContext, isChildSessionId } from "../child-context.ts";
import type { AgentManager } from "../agent-manager.ts";
import type { SubagentsRuntime } from "./runtime.ts";

type ManagerSpawnArgs = Parameters<AgentManager["spawn"]>;

type ReviewAdmission =
  | { kind: "none" }
  | { kind: "admitted"; ticket: ReviewTicket; notice: string }
  | { kind: "refused"; message: string };

type SpawnArgs = [
  piRef: ManagerSpawnArgs[0],
  ctxRef: ManagerSpawnArgs[1],
  type: string,
  prompt: string,
  options: ManagerSpawnArgs[4],
];

const MANAGER_KEY = Symbol.for("pi-subagents:manager");

const globalSlots: { [key: symbol]: RuntimeValue } = globalThis;

export function publishedManagerEntry(): RuntimeValue {
  return globalSlots[MANAGER_KEY];
}

export function unpublishManagerEntry(): void {
  delete globalSlots[MANAGER_KEY];
}

const STALE_ADMISSION_MESSAGE =
  "Session changed while the review round was being admitted; nothing was started.";

function sessionStillIs(ctxRef: ExtensionContext, rootSessionId: string): boolean {
  try {
    return ctxRef.sessionManager.getSessionId() === rootSessionId;
  } catch {
    return false;
  }
}

async function confirmAdmittedTicket(
  reviewRounds: ReviewRoundStore,
  ctxRef: ExtensionContext,
  rootSessionId: string,
  ticket: ReviewTicket,
): Promise<string | undefined> {
  if (!sessionStillIs(ctxRef, rootSessionId)) {
    await reviewRounds.release(ticket);
    return STALE_ADMISSION_MESSAGE;
  }
  if (!isAdmissionOpen(rootSessionId)) {
    await reviewRounds.release(ticket);
    return ADMISSION_CLOSED_MESSAGE;
  }
  return undefined;
}

interface ReviewRoundRequest {
  type: string;
  workTask: string | undefined;
  entry: ReviewEntry;
  expectedRoot?: string;
}

async function admitReviewRoundFor(
  reviewRounds: ReviewRoundStore,
  ctxRef: ExtensionContext,
  { type, workTask, entry, expectedRoot }: ReviewRoundRequest,
): Promise<ReviewAdmission> {
  const roundClass = roundClassOf(type);
  if (roundClass === undefined) return { kind: "none" };
  let rootSessionId: string;
  try {
    rootSessionId = ctxRef.sessionManager.getSessionId();
  } catch {
    return {
      kind: "refused",
      message: stateUnavailableMessage("session unavailable", roundClass),
    };
  }
  if (expectedRoot !== undefined && expectedRoot !== rootSessionId) {
    return { kind: "refused", message: STALE_ADMISSION_MESSAGE };
  }
  if (!isAdmissionOpen(rootSessionId))
    return { kind: "refused", message: ADMISSION_CLOSED_MESSAGE };
  const result = await reviewRounds.admit({
    rootSessionId,
    workTask: workTask ?? "",
    agentType: type,
    entry,
  });
  if (!result.ok) return { kind: "refused", message: result.message };
  const refusal = await confirmAdmittedTicket(reviewRounds, ctxRef, rootSessionId, result.ticket);
  if (refusal !== undefined) return { kind: "refused", message: refusal };
  return { kind: "admitted", ticket: result.ticket, notice: `${result.notice}\n` };
}

function ticketOf(admission: ReviewAdmission): ReviewTicket | undefined {
  return admission.kind === "admitted" ? admission.ticket : undefined;
}

function noticeOf(admission: ReviewAdmission): string {
  return admission.kind === "admitted" ? admission.notice : "";
}

function callerSafeOptions(options: ManagerSpawnArgs[4]): ManagerSpawnArgs[4] {
  return {
    reviewTicket: options.reviewTicket,
    description: options.description,
    name: options.name,
    model: options.model,
    maxTurns: options.maxTurns,
    budgets: options.budgets,
    isolated: options.isolated,
    inheritContext: options.inheritContext,
    thinkingLevel: options.thinkingLevel,
    isBackground: options.isBackground,
    bypassQueue: options.bypassQueue,
    isolation: options.isolation,
    hookWorktreePath: options.hookWorktreePath,
    cwd: options.cwd,
    invocation: options.invocation,
    modelProvenance: options.modelProvenance,
    fastModeRequested: options.fastModeRequested,
    daybreakRequested: options.daybreakRequested,
    adoptWorktree: options.adoptWorktree,
    signal: options.signal,
    onStartFailed: options.onStartFailed,
    onToolActivity: options.onToolActivity,
    onTextDelta: options.onTextDelta,
    onSessionCreated: options.onSessionCreated,
    onTurnEnd: options.onTurnEnd,
    onAssistantUsage: options.onAssistantUsage,
    onCompaction: options.onCompaction,
  };
}

function resolveLiveAgentRef(rt: SubagentsRuntime, ref: string): AgentRecord | undefined {
  const byId = rt.core.manager.getRecord(ref);
  if (byId) return byId;
  const resolved = rt.core.manager.resolveMention(ref);
  return resolved?.kind === "live" ? resolved.record : undefined;
}

function registerShellSection(
  rt: SubagentsRuntime,
  provider: ShellSectionProvider,
): ShellSectionRegistration {
  rt.state.shellSectionProvider = provider;
  rt.state.fleetSource?.setShellSection(provider);
  let registered = true;
  return {
    unregister: () => {
      if (!registered) return;
      registered = false;
      if (rt.state.shellSectionProvider !== provider) return;
      rt.state.shellSectionProvider = undefined;
      rt.state.fleetSource?.setShellSection(undefined);
    },
  };
}

function stopFromRegistry(rt: SubagentsRuntime, id: string): boolean {
  const record = rt.core.manager.getRecord(id);
  if (!record || !rt.core.manager.abort(id)) return false;
  rt.notifications.emitLifecycle("subagents:stopped", rt.notifications.buildEventData(record));
  return true;
}

interface TopLevelSpawners {
  spawnTopLevel: (...args: SpawnArgs) => string;
  spawnInternalTopLevel: (...args: SpawnArgs) => string;
}

function createRegistryEntry(rt: SubagentsRuntime, spawners: TopLevelSpawners) {
  return {
    waitForAll: () => rt.core.manager.waitForAll(),
    hasRunning: () => rt.core.manager.hasRunning(),
    getAllRecords: () => rt.core.manager.listAgents(),
    stop: (id: string) => stopFromRegistry(rt, id),
    registerShellSection: (provider: ShellSectionProvider): ShellSectionRegistration =>
      registerShellSection(rt, provider),
    spawn: (...args: SpawnArgs) => {
      rt.refreshAgentsInBackground();
      return spawners.spawnTopLevel(...args);
    },
    spawnInternal: (...args: SpawnArgs) => {
      rt.refreshAgentsInBackground();
      return spawners.spawnInternalTopLevel(...args);
    },
    getRecord: (id: string) => {
      const record = rt.core.manager.getRecord(id);
      return record?.parentAgentId ? undefined : record;
    },
    disposeSettledRecord: (id: string) => rt.core.manager.disposeSettledRecord(id),
    isChildSessionContext: () => inChildSessionContext(),
    isChildSessionId: (id: string) => isChildSessionId(id),
  };
}

export type ManagerRegistryEntry = ReturnType<typeof createRegistryEntry>;

export function installManagerRegistry(rt: SubagentsRuntime) {
  const reviewRounds = new ReviewRoundStore(defaultReviewRoundsDir());
  const admitReviewRound = (
    ctxRef: ExtensionContext,
    type: string,
    workTask: string | undefined,
    entry: ReviewEntry,
    expectedRoot?: string,
  ): Promise<ReviewAdmission> =>
    admitReviewRoundFor(reviewRounds, ctxRef, { type, workTask, entry, expectedRoot });

  const spawnResolved = (...[piRef, ctxRef, type, prompt, options]: SpawnArgs): string => {
    const dispatch = resolveSpawnType(type);
    if (!dispatch.ok) throw new Error(dispatch.message);
    return rt.core.manager.spawn(piRef, ctxRef, dispatch.type, prompt, options);
  };
  const spawnTopLevel = (...[piRef, ctxRef, type, prompt, options]: SpawnArgs): string =>
    spawnResolved(piRef, ctxRef, type, prompt, callerSafeOptions(options));
  const spawnInternalTopLevel = (...[piRef, ctxRef, type, prompt, options]: SpawnArgs): string => {
    const dispatch = resolveInternalSpawnType(type);
    if (!dispatch.ok) throw new Error(dispatch.message);
    return rt.core.manager.spawn(piRef, ctxRef, dispatch.type, prompt, callerSafeOptions(options));
  };
  const resolveAgentRef = (ref: string): AgentRecord | undefined => resolveLiveAgentRef(rt, ref);

  const registryEntry = createRegistryEntry(rt, { spawnTopLevel, spawnInternalTopLevel });
  const ownsManagerRegistry = publishedManagerEntry() === undefined;
  if (ownsManagerRegistry) {
    globalSlots[MANAGER_KEY] = registryEntry;
  }

  return {
    ownsManagerRegistry,
    admitReviewRound,
    ticketOf,
    reviewRounds,
    noticeOf,
    spawnTopLevel,
    spawnResolved,
    registryEntry,
    resolveAgentRef,
  };
}
