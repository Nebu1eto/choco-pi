import type {
  ExtensionContext,
  ExtensionHandler,
  SessionBeforeCompactEvent,
  SessionBeforeCompactResult,
} from "@earendil-works/pi-coding-agent";

import { isStaleContextError } from "@choco-pi/shared/lifecycle";
import { lazyModule } from "./lazy-module.ts";
import type { CompactionRun } from "./local-summary.ts";
import {
  lossAuthorizedFor,
  OPAQUE_GUARD_NOTICE,
  opaqueCheckpointOf,
  opaqueProviderOf,
} from "./opaque-checkpoint.ts";
import { resolveOwner } from "./ownership.ts";
import type { SessionStateReader } from "./session-state.ts";
import { readSessionId } from "./shared/session.ts";

export { ANCHOR_ENTRY_TYPE, CANDIDATE_RECORD_TYPE } from "./background/entry-types.ts";
export {
  type AdoptionRoute,
  BACKGROUND_ADOPTION_SIGNAL_SYMBOL,
  type BackgroundAdoptionListener,
  type BackgroundAdoptionNotice,
  type BackgroundAdoptionOwner,
  type BackgroundAdoptionSignal,
  getBackgroundAdoptionSignal,
  readAdoptionIdentity,
} from "./background-host/adoption-signal.ts";
export { registerDefaultBackendFactories } from "./background-host/backends.ts";
export {
  candidateRecordsOf,
  findCommittedAdoption,
  latestCompactionOf,
} from "./background-host/branch.ts";
export type { BackgroundCompactionOptions } from "./background-host/owner-spec.ts";
export { resolveProviderScope } from "./background-host/provider-scope.ts";
export {
  type BackgroundCompaction,
  registerBackgroundCompaction,
} from "./background-host/register.ts";
export type { SessionStateReader } from "./session-state.ts";

const loadLocalSummary = lazyModule(() => import("./local-summary.ts"));

const CANCELLED: SessionBeforeCompactResult = { cancel: true };

function failVisibly(ctx: ExtensionContext, reason: string): SessionBeforeCompactResult {
  ctx.ui.notify(`Compaction failed: ${reason}`, "error");
  return CANCELLED;
}

function notifyContained(ctx: ExtensionContext, text: string): void {
  try {
    ctx.ui.notify(text, "warning");
  } catch (error) {
    if (!(error instanceof Error && isStaleContextError(error))) throw error;
  }
}

export interface BeforeCompactHandlerOptions {
  readonly lossAuthorized?: (sessionId: string, entryId: string) => boolean;
}

interface OpaqueRefusal {
  readonly kind: "opaque";
  readonly notice: string;
}

export function createBeforeCompactHandler(
  readState: SessionStateReader,
  options: BeforeCompactHandlerOptions = {},
): ExtensionHandler<SessionBeforeCompactEvent, SessionBeforeCompactResult> {
  const lossAuthorized = options.lossAuthorized ?? lossAuthorizedFor;
  return async (event, ctx) => {
    const run = snapshotRun(readState, event, ctx, lossAuthorized);
    if (run === undefined) return undefined;
    if ("kind" in run) {
      notifyContained(ctx, run.notice);
      return CANCELLED;
    }
    if (run.signal.aborted) return CANCELLED;
    let localSummary: Awaited<ReturnType<typeof loadLocalSummary>>;
    try {
      localSummary = await loadLocalSummary();
    } catch (error) {
      if (run.isStale()) return CANCELLED;
      return failVisibly(ctx, error instanceof Error ? error.message : String(error));
    }
    if (run.isStale()) return CANCELLED;
    const outcome = await localSummary.summarizeLocally(run);
    if (outcome.kind === "failed") return failVisibly(ctx, outcome.reason);
    if (outcome.kind === "cancelled") return CANCELLED;
    return { compaction: outcome.compaction };
  };
}

function snapshotRun(
  readState: SessionStateReader,
  event: SessionBeforeCompactEvent,
  ctx: ExtensionContext,
  lossAuthorized: (sessionId: string, entryId: string) => boolean,
): CompactionRun | OpaqueRefusal | undefined {
  const state = readState();
  const owner = resolveOwner(ctx, state.codexCompaction);
  const current = ctx.model;
  if (owner !== "local" || !current) {
    return undefined;
  }
  const model = ctx.modelRegistry.find(current.provider, current.id);
  if (model === undefined) return undefined;
  const generation = state.generation;
  const sessionId = readSessionId(ctx);
  const opaque = opaqueCheckpointOf(event.branchEntries);
  if (
    opaque !== undefined &&
    (sessionId === undefined || !lossAuthorized(sessionId, opaque.entryId))
  ) {
    return {
      kind: "opaque",
      notice: OPAQUE_GUARD_NOTICE(opaqueProviderOf(opaque.owner), opaque.entryId),
    };
  }
  const signal = event.signal;
  return {
    event,
    preparation: event.preparation,
    customInstructions: event.customInstructions,
    model,
    modelRegistry: ctx.modelRegistry,
    thinkingLevel: ctx.thinkingLevel,
    retry: state.retryPolicy,
    signal,
    isStale: () =>
      signal.aborted || readState().generation !== generation || readSessionId(ctx) !== sessionId,
  };
}
