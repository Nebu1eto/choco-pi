import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ProviderUsageSnapshot } from "../../provider-usage.ts";
import {
  closureScopeFor,
  DEFAULT_ON_USAGE_LIMIT,
  scopeCoversModel,
  scopeKey,
  type CodexUsageLimitEntry,
  type OnUsageLimit,
  type UsageLimitClassification,
  type UsageLimitClosureState,
  type UsageLimitPolicy,
  type UsageLimitRecheck,
  type UsageLimitScope,
} from "../usage-limit-contract.ts";
import { classifyUsageLimit, MAX_CLOSE_MS } from "./classifiers.ts";
import {
  corroborateUsageLimit,
  liveReading,
  windowsBlockingModel,
  withScope,
  type ExhaustedWindow,
  type QuotaReading,
  type SyntheticQuotaEvents,
  type UsageLimitCorroboration,
} from "./corroboration.ts";
import {
  defaultAccountId,
  loadModelFallbacks,
  pickFallback,
  type AccountIdResolver,
  type ModelFallbacks,
} from "./fallbacks.ts";

export type UsageLimitPolicyOptions = {
  owner: string;
  generation: number;
  readPreference: () => Promise<OnUsageLimit>;
  ctx?: ExtensionContext;
  events?: SyntheticQuotaEvents;
  fallbacks?: ModelFallbacks;
  loadFallbacks?: () => Promise<ModelFallbacks>;
  usageSnapshot?: (provider: string) => Promise<ProviderUsageSnapshot | undefined>;
  readCodexEntry?: () => CodexUsageLimitEntry | undefined;
  resolveAccountId?: AccountIdResolver;
  now?: () => number;
};

export type UsageLimitPolicyInstance = Omit<UsageLimitPolicy, "corroborate"> & {
  corroborate(classification: UsageLimitClassification): Promise<UsageLimitCorroboration>;
  recheck(
    providerKey: string,
    accountId: string,
    since?: number,
    modelId?: string,
  ): Promise<UsageLimitRecheck>;
  reopen(providerKey: string, accountId: string, at?: number, modelId?: string): void;
  accountId(provider: string): string;
  fallbacksLoaded: Promise<void>;
};

function accountKey(providerKey: string, accountId: string): string {
  return `${providerKey}\u0000${accountId}`;
}

function closedKey(providerKey: string, accountId: string, scope?: UsageLimitScope): string {
  return `${accountKey(providerKey, accountId)}\u0000${scopeKey(scope)}`;
}

type ClosedAccount = { until: number; closedAt: number; scope?: UsageLimitScope };

export type RecheckTarget =
  | { kind: "closure"; scope?: UsageLimitScope }
  | { kind: "model"; modelId: string };

function exhaustedDetail(windows: readonly ExhaustedWindow[]): string {
  const labels = windows.flatMap((window) => (window.label ? [window.label] : []));
  return labels.length > 0
    ? `live usage shows ${labels.join(", ")} exhausted`
    : "live usage shows the quota exhausted";
}

export function recheckReading(
  reading: QuotaReading | undefined,
  closedAt: number,
  now: number,
  target: RecheckTarget = { kind: "closure" },
): UsageLimitRecheck {
  if (!reading) return { open: true, detail: "no live usage data" };
  const fresh = reading.observedAt >= closedAt;
  const current = reading.exhausted.filter(
    (window) => fresh || window.resetAt === undefined || window.resetAt > now,
  );
  let blocking: ExhaustedWindow[];
  let scope: UsageLimitScope | undefined;
  if (target.kind === "model") {
    ({ blocking, scope } = windowsBlockingModel(current, target.modelId));
  } else {
    const own = target.scope;
    blocking = current.filter(
      (window) => window.scope === undefined || (own !== undefined && window.scope === own.name),
    );
    scope = blocking.some((window) => window.scope === undefined) ? undefined : own;
  }
  if (blocking.length === 0) {
    return { open: true, detail: fresh ? "live usage shows capacity" : "no current usage data" };
  }
  const resets = blocking.map((window) => window.resetAt);
  const known = resets.every((reset) => reset !== undefined && reset > now);
  const result: UsageLimitRecheck = { open: false, detail: exhaustedDetail(blocking) };
  if (known) {
    let until = now;
    for (const reset of resets) if (reset !== undefined && reset > until) until = reset;
    result.until = until;
  }
  if (scope !== undefined) result.scope = scope;
  return result;
}

function closedAnswer(entries: readonly ClosedAccount[], detail?: string): UsageLimitRecheck {
  let until: number | undefined;
  for (const entry of entries) if (until === undefined || entry.until > until) until = entry.until;
  const answer: UsageLimitRecheck = { open: false };
  if (until !== undefined) answer.until = until;
  if (detail !== undefined) answer.detail = detail;
  const scoped = entries.every((entry) => entry.scope !== undefined);
  const scope = scoped ? entries[0]?.scope : undefined;
  if (scope !== undefined) answer.scope = scope;
  answer.inForce = entries.map((entry) => {
    const state: UsageLimitClosureState = { until: entry.until };
    if (entry.scope !== undefined) state.scope = entry.scope;
    return state;
  });
  return answer;
}

const SUCCEEDED_AFTER_LIMIT = "a request succeeded after the limit";

type PolicyCore = {
  options: UsageLimitPolicyOptions;
  now: () => number;
  closed: Map<string, ClosedAccount>;
  succeededAt: Map<string, Map<string, number>>;
};

type AccountRef = { providerKey: string; accountId: string };

type ClosureEntry = [string, ClosedAccount];

type PendingClosure = { key: string; entry: ClosedAccount; closedAt: number };

type RecheckTally = { stillClosed: ClosedAccount[]; detail?: string; openDetail?: string };

type FallbackState = { table: ModelFallbacks | undefined; loaded: Promise<void> };

function blocksModel(entry: ClosedAccount, modelId: string | undefined): boolean {
  return (
    entry.scope === undefined || (modelId !== undefined && scopeCoversModel(entry.scope, modelId))
  );
}

function blockingClosures(
  core: PolicyCore,
  ref: AccountRef,
  modelId: string | undefined,
  at: number,
): ClosureEntry[] {
  const prefix = `${accountKey(ref.providerKey, ref.accountId)}\u0000`;
  const result: ClosureEntry[] = [];
  for (const [key, entry] of core.closed) {
    if (!key.startsWith(prefix)) continue;
    if (at >= entry.until) {
      core.closed.delete(key);
      continue;
    }
    if (blocksModel(entry, modelId)) result.push([key, entry]);
  }
  return result;
}

function latestSuccess(
  core: PolicyCore,
  ref: AccountRef,
  scope: UsageLimitScope | undefined,
): number | undefined {
  let latest: number | undefined;
  for (const [modelId, at] of core.succeededAt.get(accountKey(ref.providerKey, ref.accountId)) ??
    []) {
    if (scope !== undefined && (modelId === "" || !scopeCoversModel(scope, modelId))) continue;
    if (latest === undefined || at > latest) latest = at;
  }
  return latest;
}

function succeededSince(
  core: PolicyCore,
  ref: AccountRef,
  scope: UsageLimitScope | undefined,
  closedAt: number,
): boolean {
  const success = latestSuccess(core, ref, scope);
  return success !== undefined && success >= closedAt;
}

function readLive(core: PolicyCore, providerKey: string): Promise<QuotaReading | undefined> {
  const { options } = core;
  return liveReading(
    { usageSnapshot: options.usageSnapshot, extension: options.ctx, events: options.events },
    providerKey,
  );
}

function widenClosure(
  core: PolicyCore,
  ref: AccountRef,
  entry: ClosedAccount,
  at: number,
): ClosedAccount {
  const wideKey = closedKey(ref.providerKey, ref.accountId);
  const existing = core.closed.get(wideKey);
  if (existing !== undefined) {
    existing.until = Math.max(existing.until, entry.until);
    return existing;
  }
  const widened: ClosedAccount = { until: entry.until, closedAt: at };
  core.closed.set(wideKey, widened);
  return widened;
}

async function recheckUnrecorded(
  core: PolicyCore,
  ref: AccountRef,
  since: number | undefined,
  modelId: string | undefined,
): Promise<UsageLimitRecheck> {
  const closedAt = since ?? 0;
  const proving = modelId === undefined ? undefined : { name: "", models: [modelId], exact: true };
  if (succeededSince(core, ref, proving, closedAt)) {
    return { open: true, detail: SUCCEEDED_AFTER_LIMIT };
  }
  const reading = await readLive(core, ref.providerKey);
  const current = core.now();
  if (succeededSince(core, ref, proving, closedAt)) {
    return { open: true, detail: SUCCEEDED_AFTER_LIMIT };
  }
  const written = blockingClosures(core, ref, modelId, current);
  if (written.length > 0) return closedAnswer(written.map(([, entry]) => entry));
  const result = recheckReading(
    reading,
    closedAt,
    current,
    modelId === undefined ? { kind: "closure" } : { kind: "model", modelId },
  );
  if (result.open) return result;
  const state: UsageLimitClosureState = {};
  if (result.scope !== undefined) state.scope = result.scope;
  if (result.until !== undefined) state.until = result.until;
  return { ...result, inForce: [state] };
}

function reopenChecked(core: PolicyCore, key: string, entry: ClosedAccount): void {
  if (core.closed.get(key) === entry) core.closed.delete(key);
}

function closureTarget(entry: ClosedAccount): RecheckTarget {
  const exactModel = entry.scope?.exact === true ? entry.scope.models[0] : undefined;
  return exactModel === undefined
    ? { kind: "closure", scope: entry.scope }
    : { kind: "model", modelId: exactModel };
}

function pendingClosures(
  core: PolicyCore,
  ref: AccountRef,
  checked: readonly ClosureEntry[],
  since: number | undefined,
): PendingClosure[] {
  const pending: PendingClosure[] = [];
  for (const [key, entry] of checked) {
    const closedAt = Math.max(entry.closedAt, since ?? 0);
    if (succeededSince(core, ref, entry.scope, closedAt)) reopenChecked(core, key, entry);
    else pending.push({ key, entry, closedAt });
  }
  return pending;
}

function keepClosed(
  core: PolicyCore,
  ref: AccountRef,
  entry: ClosedAccount,
  result: UsageLimitRecheck,
  current: number,
  tally: RecheckTally,
): void {
  if (result.until !== undefined) entry.until = Math.min(result.until, current + MAX_CLOSE_MS);
  tally.detail ??= result.detail;
  tally.stillClosed.push(entry);
  if (entry.scope === undefined || result.scope !== undefined) return;
  const wide = widenClosure(core, ref, entry, current);
  if (!tally.stillClosed.includes(wide)) tally.stillClosed.push(wide);
}

function tallyPending(
  core: PolicyCore,
  ref: AccountRef,
  closure: PendingClosure,
  reading: QuotaReading | undefined,
  current: number,
  tally: RecheckTally,
): void {
  const { key, entry, closedAt } = closure;
  if (core.closed.get(key) !== entry) {
    tally.openDetail ??= SUCCEEDED_AFTER_LIMIT;
    return;
  }
  if (succeededSince(core, ref, entry.scope, closedAt)) {
    tally.openDetail ??= SUCCEEDED_AFTER_LIMIT;
    reopenChecked(core, key, entry);
    return;
  }
  const result = recheckReading(reading, closedAt, current, closureTarget(entry));
  if (result.open) {
    tally.openDetail ??= result.detail;
    reopenChecked(core, key, entry);
    return;
  }
  keepClosed(core, ref, entry, result, current, tally);
}

function isSameClosure(checked: readonly ClosureEntry[], [key, entry]: ClosureEntry): boolean {
  return checked.some(([oldKey, old]) => oldKey === key && old === entry);
}

async function recheckRecorded(
  core: PolicyCore,
  ref: AccountRef,
  checked: readonly ClosureEntry[],
  since: number | undefined,
  modelId: string | undefined,
): Promise<UsageLimitRecheck> {
  const pending = pendingClosures(core, ref, checked, since);
  if (pending.length === 0) return { open: true, detail: SUCCEEDED_AFTER_LIMIT };
  const reading = await readLive(core, ref.providerKey);
  const current = core.now();
  const written = blockingClosures(core, ref, modelId, current).filter(
    (closure) => !isSameClosure(checked, closure),
  );
  if (written.length > 0) return closedAnswer(written.map(([, entry]) => entry));
  const tally: RecheckTally = { stillClosed: [] };
  for (const closure of pending) tallyPending(core, ref, closure, reading, current, tally);
  if (tally.stillClosed.length > 0) return closedAnswer(tally.stillClosed, tally.detail);
  return tally.openDetail === undefined ? { open: true } : { open: true, detail: tally.openDetail };
}

function loadFallbackState(options: UsageLimitPolicyOptions): FallbackState {
  const state: FallbackState = { table: options.fallbacks, loaded: Promise.resolve() };
  if (state.table) return state;
  const loadFallbacks = options.loadFallbacks ?? (() => loadModelFallbacks());
  state.loaded = new Promise<ModelFallbacks>((resolve) => {
    resolve(loadFallbacks());
  }).then(
    (table) => {
      state.table = table;
    },
    () => undefined,
  );
  return state;
}

async function readPreferenceOrDefault(
  options: UsageLimitPolicyOptions,
  fallbacks: FallbackState,
): Promise<OnUsageLimit> {
  let preference: OnUsageLimit;
  try {
    preference = await options.readPreference();
  } catch {
    preference = DEFAULT_ON_USAGE_LIMIT;
  }
  await fallbacks.loaded;
  return preference;
}

function ownCodexEntry(
  options: UsageLimitPolicyOptions,
  classification: UsageLimitClassification,
): CodexUsageLimitEntry | undefined {
  const ownFailure =
    classification.sessionId === undefined || classification.sessionId === options.owner;
  if (!ownFailure) return undefined;
  try {
    return options.readCodexEntry?.();
  } catch {
    return undefined;
  }
}

async function corroborateClassification(
  core: PolicyCore,
  fallbacks: FallbackState,
  classification: UsageLimitClassification,
): Promise<UsageLimitCorroboration> {
  const { options, now } = core;
  const corroboration = await corroborateUsageLimit(
    {
      usageSnapshot: options.usageSnapshot,
      extension: options.ctx,
      events: options.events,
      codexEntry: ownCodexEntry(options, classification),
      now,
    },
    classification,
  );
  await fallbacks.loaded;
  const scope = closureScopeFor(
    corroboration.classification,
    corroboration.evidence === "confirmed",
  );
  if (scope === corroboration.classification.scope) return corroboration;
  return { ...corroboration, classification: withScope(corroboration.classification, scope) };
}

function closeAccount(
  core: PolicyCore,
  ref: AccountRef,
  untilMs: number,
  scope: UsageLimitScope | undefined,
): void {
  if (Number.isNaN(untilMs)) return;
  const closedAt = core.now();
  const entry: ClosedAccount = {
    until: Math.min(untilMs, closedAt + MAX_CLOSE_MS),
    closedAt,
  };
  if (scope !== undefined) {
    entry.scope = { name: scope.name, models: [...scope.models] };
    if (scope.exact === true) entry.scope.exact = true;
  }
  core.closed.set(closedKey(ref.providerKey, ref.accountId, scope), entry);
}

function reopenAccount(
  core: PolicyCore,
  ref: AccountRef,
  at: number,
  modelId: string | undefined,
): void {
  const account = accountKey(ref.providerKey, ref.accountId);
  const byModel = core.succeededAt.get(account) ?? new Map<string, number>();
  const model = modelId ?? "";
  byModel.set(model, Math.max(byModel.get(model) ?? at, at));
  core.succeededAt.set(account, byModel);
  for (const [key, entry] of blockingClosures(core, ref, modelId, core.now())) {
    if (at >= entry.closedAt) core.closed.delete(key);
  }
}

function recheckAccount(
  core: PolicyCore,
  ref: AccountRef,
  since: number | undefined,
  modelId: string | undefined,
): Promise<UsageLimitRecheck> {
  const checked = blockingClosures(core, ref, modelId, core.now());
  if (checked.length === 0) return recheckUnrecorded(core, ref, since, modelId);
  return recheckRecorded(core, ref, checked, since, modelId);
}

export function createUsageLimitPolicy(options: UsageLimitPolicyOptions): UsageLimitPolicyInstance {
  const now = options.now ?? Date.now;
  const resolveAccountId = options.resolveAccountId ?? defaultAccountId;
  const core: PolicyCore = { options, now, closed: new Map(), succeededAt: new Map() };
  const fallbacks = loadFallbackState(options);
  return {
    owner: options.owner,
    generation: options.generation,
    fallbacksLoaded: fallbacks.loaded,
    preference: () => readPreferenceOrDefault(options, fallbacks),
    classify: (input) => classifyUsageLimit({ ...input, now: now() }),
    corroborate: (classification) => corroborateClassification(core, fallbacks, classification),
    pickFallback: (current, context) =>
      fallbacks.table
        ? pickFallback(fallbacks.table, current, context, resolveAccountId)
        : undefined,
    accountId: (provider) => resolveAccountId(provider),
    closeProvider: (providerKey, accountId, untilMs, scope) => {
      closeAccount(core, { providerKey, accountId }, untilMs, scope);
    },
    isClosed: (providerKey, accountId, at = now(), modelId) =>
      blockingClosures(core, { providerKey, accountId }, modelId, at).length > 0,
    reopen: (providerKey, accountId, at = now(), modelId) => {
      reopenAccount(core, { providerKey, accountId }, at, modelId);
    },
    recheck: (providerKey, accountId, since, modelId) =>
      recheckAccount(core, { providerKey, accountId }, since, modelId),
  };
}
