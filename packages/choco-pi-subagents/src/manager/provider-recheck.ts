import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  blockingUsageLimitClosure,
  clearUsageLimitClosure,
  confirmUsageLimitClosure,
  transientBlockLevel,
  ProviderUnavailableError,
  providerUnavailableMessage,
  usageLimitClosuresFor,
  type UsageLimitClosure,
  type UsageLimitClosureKey,
} from "../provider-health.ts";
import {
  accountIdWithPolicy,
  isClosedWithPolicy,
  readUsageLimitPolicy,
  recheckWithPolicy,
  reopenWithPolicy,
  scopeKey,
  type UsageLimitPolicy,
} from "../usage-limit-seam.ts";
import type {
  UsageModelRegistry,
  UsageLimitScope,
  SpawnOptions,
  ManagerState,
} from "./contracts.ts";
import {
  scopedModelKeys,
  accountKey,
  sessionRootOf,
  providerKeyFor,
  modelIdFor,
  closuresRewritten,
} from "./state.ts";
import { getDormant } from "./revival-journal.ts";

export function isProviderAvailable(
  mgr: ManagerState,
  providerKey: string,
  owner?: string,
  modelId?: string,
): boolean {
  return providerBlock(mgr, providerKey, owner, modelId) === undefined;
}

export function managerProviderUnavailableMessage(
  mgr: ManagerState,
  providerKey: string,
  owner?: string,
  modelId?: string,
): string {
  const key = providerKey.toLowerCase();
  const block = providerBlock(mgr, key, owner, modelId);
  return providerUnavailableMessage(key, block?.closure, modelId, block?.modelOnly);
}

export function unavailableError(
  mgr: ManagerState,
  providerKey: string,
  owner: string | undefined,
  modelId: string | undefined,
): Error {
  const key = providerKey.toLowerCase();
  const block = providerBlock(mgr, key, owner, modelId);
  return new ProviderUnavailableError(key, block?.closure, modelId, block?.modelOnly);
}

export async function refreshProviderBlock(
  mgr: ManagerState,
  providerKey: string,
  owner: string | undefined,
  modelId?: string,
): Promise<void> {
  await closureRecheck(mgr, providerKey, owner, modelId);
}

export function closureRecheck(
  mgr: ManagerState,
  providerKey: string,
  owner: string | undefined,
  modelId: string | undefined,
): Promise<void> | undefined {
  if (owner === undefined || mgr.disposed) return undefined;
  const key = providerKey.toLowerCase();
  if (providerBlock(mgr, key, owner, modelId)?.usage !== true) return undefined;
  const policy = readUsageLimitPolicy(owner);
  if (policy?.recheck === undefined) return undefined;
  const accountId = accountFor(mgr, owner, key, policy);
  const id = `${owner}\u0000${key}\u0000${accountId}\u0000${modelId ?? ""}`;
  const existing = mgr.closureRechecks.get(id);
  if (existing !== undefined) return existing;
  const recheck = recheckClosure(
    mgr,
    policy,
    { owner, providerKey: key, accountId },
    modelId,
  ).finally(() => {
    if (mgr.closureRechecks.get(id) === recheck) mgr.closureRechecks.delete(id);
  });
  mgr.closureRechecks.set(id, recheck);
  return recheck;
}

type RecheckResult = NonNullable<Awaited<ReturnType<typeof recheckWithPolicy>>>;

type ClosureEntry = ReturnType<typeof usageLimitClosuresFor>[number];

type InForceState = NonNullable<RecheckResult["inForce"]>[number];

function latestClosedAt(entries: ClosureEntry[]): number | undefined {
  let since: number | undefined;
  for (const { closure } of entries) {
    if (closure.closedAt !== undefined && (since === undefined || closure.closedAt > since)) {
      since = closure.closedAt;
    }
  }
  return since;
}

export async function recheckClosure(
  mgr: ManagerState,
  policy: UsageLimitPolicy,
  key: { owner: string; providerKey: string; accountId: string },
  modelId: string | undefined,
): Promise<void> {
  const before = usageLimitClosuresFor(key, modelId);
  const since = latestClosedAt(before);
  const result = await recheckWithPolicy(policy, key.providerKey, key.accountId, since, modelId);
  if (mgr.disposed || readUsageLimitPolicy(key.owner) !== policy || result === undefined) return;
  if (closuresRewritten(before, usageLimitClosuresFor(key, modelId))) return;
  if (result.open) {
    for (const entry of before) clearUsageLimitClosure(entry.key);
    return;
  }
  applyRecheckedClosures(key, before, result);
}

function applyRecheckedClosures(
  key: UsageLimitClosureKey,
  before: ClosureEntry[],
  result: RecheckResult,
): void {
  const inForce: InForceState[] = result.inForce ?? [{ scope: result.scope, until: result.until }];
  const states = new Map(inForce.map((state) => [scopeKey(state.scope), state]));
  for (const entry of before) reconcileClosure(entry, states, result);
  for (const state of states.values()) {
    const confirmed: UsageLimitClosureKey = { ...key };
    if (state.scope !== undefined) confirmed.scope = state.scope;
    confirmUsageLimitClosure(confirmed, state.until, result.detail);
  }
}

function reconcileClosure(
  entry: ClosureEntry,
  states: Map<string, InForceState>,
  result: RecheckResult,
): void {
  const state = states.get(scopeKey(entry.key.scope));
  if (state === undefined) {
    if (result.inForce !== undefined || entry.key.scope === undefined) {
      clearUsageLimitClosure(entry.key);
    }
    return;
  }
  states.delete(scopeKey(entry.key.scope));
  confirmUsageLimitClosure(entry.key, state.until, result.detail);
}

export function spawnOwner(
  mgr: ManagerState,
  ctx: ExtensionContext,
  options: SpawnOptions,
): string | undefined {
  const parent =
    options.parentAgentId === undefined ? undefined : mgr.usageScopes.get(options.parentAgentId);
  return options.rootSessionId ?? parent?.owner ?? sessionRootOf(ctx);
}

export async function refreshSpawnProvider(
  mgr: ManagerState,
  ctx: ExtensionContext,
  options: SpawnOptions,
): Promise<void> {
  await closureRecheck(
    mgr,
    providerKeyFor(options, ctx),
    spawnOwner(mgr, ctx, options),
    modelIdFor(options, ctx),
  );
}

export async function refreshResumeProvider(
  mgr: ManagerState,
  id: string,
  model?: string,
  ctx?: ExtensionContext,
): Promise<void> {
  await resumeRecheck(mgr, id, model, ctx);
}

interface ModelTarget {
  provider: string;
  id: string;
}

function parseModelTarget(model: string | undefined): ModelTarget | undefined {
  if (model === undefined) return undefined;
  const slash = model.indexOf("/");
  if (slash <= 0) return undefined;
  return { provider: model.slice(0, slash), id: model.slice(slash + 1) };
}

interface RecheckTarget {
  provider: string;
  modelId: string | undefined;
}

function recheckTarget(
  requested: ModelTarget | undefined,
  fallback: ModelTarget | undefined,
): RecheckTarget | undefined {
  const provider = requested?.provider ?? fallback?.provider;
  if (provider === undefined) return undefined;
  return { provider, modelId: requested === undefined ? fallback?.id : requested.id };
}

export function resumeRecheck(
  mgr: ManagerState,
  id: string,
  model: string | undefined,
  ctx: ExtensionContext | undefined,
): Promise<void> | undefined {
  const requested = parseModelTarget(model);
  const record = mgr.agents.get(id);
  if (record !== undefined) {
    const target = recheckTarget(requested, record.session?.model);
    if (target === undefined) return undefined;
    return closureRecheck(mgr, target.provider, mgr.usageScopes.get(id)?.owner, target.modelId);
  }
  const saved = getDormant(mgr, id);
  if (saved === undefined) return undefined;
  const target = recheckTarget(requested, saved.model ?? ctx?.model);
  if (target === undefined) return undefined;
  const owner =
    mgr.journalSink?.rootSessionId ?? (ctx === undefined ? undefined : sessionRootOf(ctx));
  return closureRecheck(mgr, target.provider, owner, target.modelId);
}

export function reopenAfterSuccess(
  mgr: ManagerState,
  owner: string | undefined,
  providerKey: string,
  startedAt: number,
  modelId: string | undefined,
) {
  if (owner === undefined) return;
  const key = providerKey.toLowerCase();
  const policy = readUsageLimitPolicy(owner);
  const accountId = accountFor(mgr, owner, key, policy);
  if (policy !== undefined) reopenWithPolicy(policy, key, accountId, startedAt, modelId);
  for (const entry of usageLimitClosuresFor({ owner, providerKey: key, accountId }, modelId)) {
    if (startedAt >= (entry.closure.closedAt ?? Number.POSITIVE_INFINITY)) {
      clearUsageLimitClosure(entry.key);
    }
  }
}

export function accountFor(
  mgr: ManagerState,
  owner: string,
  providerKey: string,
  policy: UsageLimitPolicy | undefined = readUsageLimitPolicy(owner),
): string {
  const key = providerKey.toLowerCase();
  const fromPolicy = policy === undefined ? undefined : accountIdWithPolicy(policy, key);
  return fromPolicy ?? mgr.classifiedAccounts.get(accountKey(owner, key)) ?? "default";
}

export function providerBlock(
  mgr: ManagerState,
  providerKey: string,
  owner: string | undefined,
  modelId?: string,
): { closure?: UsageLimitClosure; usage: boolean; modelOnly: boolean } | undefined {
  const key = providerKey.toLowerCase();
  if (owner !== undefined) {
    const policy = readUsageLimitPolicy(owner);
    const accountId = accountFor(mgr, owner, key, policy);
    const closure = blockingUsageLimitClosure({ owner, providerKey: key, accountId }, modelId);
    const policyWide = policy !== undefined && isClosedWithPolicy(policy, key, accountId);
    if (policyWide && closure?.scope !== undefined) {
      return { usage: true, modelOnly: false };
    }
    if (policy !== undefined && isClosedWithPolicy(policy, key, accountId, modelId)) {
      const modelOnly =
        modelId !== undefined &&
        !policyWide &&
        (closure === undefined || closure.scope !== undefined);
      return { closure, usage: true, modelOnly };
    }
    if (closure !== undefined) {
      return {
        closure,
        usage: true,
        modelOnly: modelId !== undefined && closure.scope !== undefined,
      };
    }
  }
  const level = transientBlockLevel(key, modelId);
  return level === undefined ? undefined : { usage: false, modelOnly: level === "model" };
}

export function captureUsageScope(
  mgr: ManagerState,
  ctx: ExtensionContext,
  options: SpawnOptions,
): UsageLimitScope {
  const parent =
    options.parentAgentId === undefined ? undefined : mgr.usageScopes.get(options.parentAgentId);
  const owner = spawnOwner(mgr, ctx, options);
  const scoped = scopedModelKeys(ctx);
  const modelRegistry: UsageModelRegistry | undefined = ctx.modelRegistry;
  return {
    owner,
    cwd: ctx.cwd ?? parent?.cwd ?? process.cwd(),
    modelRegistry: modelRegistry ?? parent?.modelRegistry,
    scoped: scoped.length > 0 ? scoped : (parent?.scoped ?? []),
  };
}
