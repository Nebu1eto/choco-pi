import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelEntry } from "../model-resolver.ts";
import { checkModelScope } from "../model-scope.ts";
import { providerUnavailableMessage } from "../provider-health.ts";
import type { JournalAgentSnapshot } from "../revival-journal.ts";
import { claimSessionFile, waitForSessionFileRelease } from "../session-file-ownership.ts";
import type { SubagentType } from "../types.ts";
import { probeWorktree } from "../worktree-probe.ts";
import { providerBlock } from "./provider-recheck.ts";
import {
  SESSION_FILE_RELEASE_TIMEOUT_MS,
  type AdoptedWorktree,
  type ManagerState,
  type PrepareOutcome,
  type PreparedRevival,
  type RevivalContext,
  type RevivalTypeResolution,
  type SessionClaim,
} from "./contracts.ts";
import { ownerToken } from "./state.ts";
import { directoryExists, fileExists } from "./suspend-revival.ts";

type PrepareStop = Exclude<PrepareOutcome, { kind: "ok" }>;

type Step<Value> = { kind: "continue"; value: Value } | PrepareStop;

type RevivalContextModel = RevivalContext["ctx"];

interface RevivalSession {
  claim: SessionClaim | undefined;
  freshPrompt: string | undefined;
}

interface RegistryLookup {
  model: Model<Api> | undefined;
  available: ModelEntry[];
}

function proceed<Value>(value: Value): Step<Value> {
  return { kind: "continue", value };
}

function stale(): PrepareStop {
  return { kind: "stale" };
}

function permanent(reason: string): PrepareStop {
  return { kind: "failed", reason, journal: true };
}

export async function prepareRevival(
  mgr: ManagerState,
  snapshot: JournalAgentSnapshot,
  mode: PreparedRevival["mode"],
  clean: boolean | undefined,
  revivals: number,
  context: RevivalContext,
  isCurrent: () => boolean,
): Promise<PrepareOutcome> {
  if (snapshot.options.sideConversation === true) {
    return permanent("/btw answers are not revivable.");
  }
  const type = await resolveRevivalType(snapshot, context, isCurrent);
  if (type.kind !== "continue") return type;
  const model = resolveRevivalModel(snapshot, context.ctx);
  if (model.kind !== "continue") return model;
  if (mode !== "rearm") {
    const blocked = providerBlockFailure(mgr, model.value ?? context.ctx.model);
    if (blocked !== undefined) return blocked;
  }
  const steers = [...(snapshot.steers ?? []), ...(snapshot.usageWait?.steers ?? [])];
  if (keptOnlyInMemory(snapshot)) {
    return permanent(
      "Not revivable: its session was kept in memory (persist_session: false), so there is nothing to continue from.",
    );
  }
  const adopt = await adoptRevivalWorktree(mgr, snapshot.worktree, isCurrent);
  if (adopt.kind !== "continue") return adopt;
  const session = await reclaimRevivalSession(mgr, snapshot, mode, isCurrent);
  if (session.kind !== "continue") return session;
  return {
    kind: "ok",
    prepared: {
      snapshot,
      mode,
      clean,
      revivals,
      type: type.value,
      model: model.value,
      adopt: adopt.value,
      claim: session.value.claim,
      freshPrompt: session.value.freshPrompt,
      steers,
    },
  };
}

async function resolveRevivalType(
  snapshot: JournalAgentSnapshot,
  context: RevivalContext,
  isCurrent: () => boolean,
): Promise<Step<SubagentType>> {
  if (context.resolveType === undefined) return proceed(snapshot.type);
  let resolved: RevivalTypeResolution;
  try {
    resolved = await context.resolveType(snapshot.type);
  } catch (err) {
    if (!isCurrent()) return stale();
    return permanent(err instanceof Error ? err.message : String(err));
  }
  if (!isCurrent()) return stale();
  if (!resolved.ok) return permanent(resolved.message);
  return proceed(resolved.type);
}

function lookupRegistryModel(
  ctx: RevivalContextModel,
  ref: { provider: string; id: string },
): RegistryLookup {
  try {
    const model = ctx.modelRegistry.find(ref.provider, ref.id);
    return { model, available: ctx.modelRegistry.getAvailable() };
  } catch {
    return { model: undefined, available: [] };
  }
}

function resolveRevivalModel(
  snapshot: JournalAgentSnapshot,
  ctx: RevivalContextModel,
): Step<Model<Api> | undefined> {
  if (snapshot.model === undefined) return proceed(undefined);
  const key = `${snapshot.model.provider}/${snapshot.model.id}`;
  const { model, available } = lookupRegistryModel(ctx, snapshot.model);
  const wanted = key.toLowerCase();
  if (
    model === undefined ||
    !available.some((entry) => `${entry.provider}/${entry.id}`.toLowerCase() === wanted)
  ) {
    return permanent(
      `Model not available: "${key}" (unknown to the registry or missing authentication).`,
    );
  }
  const verdict = checkModelScope({
    model,
    cwd: ctx.cwd,
    modelRegistry: ctx.modelRegistry,
    callerSupplied: true,
    agentLabel: snapshot.type,
    modelInput: key,
  });
  if (verdict.kind === "error") return permanent(verdict.message);
  return proceed(model);
}

function providerBlockFailure(
  mgr: ManagerState,
  target: Model<Api> | undefined,
): PrepareStop | undefined {
  const providerKey = (target?.provider ?? "unknown").toLowerCase();
  const block = providerBlock(mgr, providerKey, mgr.journalSink?.rootSessionId, target?.id);
  if (block === undefined) return undefined;
  return permanent(
    providerUnavailableMessage(providerKey, block.closure, target?.id, block.modelOnly),
  );
}

function keptOnlyInMemory(snapshot: JournalAgentSnapshot): boolean {
  return (
    snapshot.inMemorySession === true &&
    snapshot.sessionFile === undefined &&
    snapshot.status !== "queued"
  );
}

async function adoptRevivalWorktree(
  mgr: ManagerState,
  worktree: JournalAgentSnapshot["worktree"],
  isCurrent: () => boolean,
): Promise<Step<AdoptedWorktree | undefined>> {
  if (worktree === undefined) return proceed(undefined);
  const missing = await missingWorktreeReason(mgr, worktree);
  if (!isCurrent()) return stale();
  if (missing !== undefined) return permanent(missing);
  return proceed({ ...worktree });
}

async function missingWorktreeReason(
  mgr: ManagerState,
  worktree: NonNullable<JournalAgentSnapshot["worktree"]>,
): Promise<string | undefined> {
  if (worktree.hookManaged === true) {
    if (await directoryExists(mgr, worktree.path)) return undefined;
    return `Isolated worktree ${worktree.path} (branch "${worktree.branch}") no longer exists.`;
  }
  const probe = await probeWorktree(worktree);
  return probe.present ? undefined : probe.message;
}

async function reclaimRevivalSession(
  mgr: ManagerState,
  snapshot: JournalAgentSnapshot,
  mode: PreparedRevival["mode"],
  isCurrent: () => boolean,
): Promise<Step<RevivalSession>> {
  const file = snapshot.sessionFile;
  if (file !== undefined && (await fileExists(mgr, file))) {
    return claimRevivalSessionFile(mgr, snapshot, file, isCurrent);
  }
  if (!isCurrent()) return stale();
  return freshStartFallback(snapshot, mode, file);
}

async function claimRevivalSessionFile(
  mgr: ManagerState,
  snapshot: JournalAgentSnapshot,
  file: string,
  isCurrent: () => boolean,
): Promise<Step<RevivalSession>> {
  if (!isCurrent()) return stale();
  const outcome = await waitForSessionFileRelease(file, {
    timeoutMs: SESSION_FILE_RELEASE_TIMEOUT_MS,
  });
  if (!isCurrent()) return stale();
  const token = ownerToken(mgr, snapshot.id, 1);
  if (outcome !== "released" || !claimSessionFile(file, token)) {
    return {
      kind: "failed",
      reason: `Session file ${file} is still in use by another owner; it was not reopened.`,
      journal: false,
    };
  }
  return proceed({ claim: { file, token }, freshPrompt: undefined });
}

function freshStartFallback(
  snapshot: JournalAgentSnapshot,
  mode: PreparedRevival["mode"],
  file: string | undefined,
): Step<RevivalSession> {
  if (mode === "rearm" || mode === "resume") {
    return permanent(
      file === undefined
        ? "No saved session file to continue from."
        : `Session file ${file} is missing.`,
    );
  }
  if (snapshot.prompt === undefined) {
    return permanent(
      file === undefined
        ? "No saved session file or original prompt to continue from."
        : `Session file ${file} is missing and the original prompt was not kept.`,
    );
  }
  return proceed({ claim: undefined, freshPrompt: snapshot.prompt });
}
