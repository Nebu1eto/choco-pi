import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isRuntimeRecord, type RuntimeValue } from "../runtime-values.ts";
import { fetchUsageJson, identityKey, type UsageCache } from "../usage-cache.ts";
import {
  currencyValue,
  dateValue,
  formatNumber,
  numberValue,
  providerToken,
  stringValue,
  usageCache,
  withCacheNote,
} from "./helpers.ts";
import {
  clampPercent,
  USAGE_POLICY,
  type ProviderUsage,
  type UsageProviderAdapter,
  type UsageWindow,
} from "./types.ts";

const MIN_PACE_INTERVAL_MS = 30_000;

type RefillReading = { capacity: number; remaining: number };

type SyntheticReadings = { weekly?: RefillReading };

function remainingCreditsDetail(value: RuntimeValue): string | undefined {
  const remaining = stringValue(value);
  return remaining ? `${remaining} remaining` : undefined;
}

export function syntheticReadings(payload: RuntimeValue): SyntheticReadings {
  if (!isRuntimeRecord(payload)) return {};
  const readings: SyntheticReadings = {};
  const plan = isRuntimeRecord(payload.planWeeklyLimit) ? payload.planWeeklyLimit : undefined;
  const planRemaining = plan ? numberValue(plan.percentRemaining) : undefined;
  if (planRemaining !== undefined) {
    readings.weekly = { capacity: 100, remaining: planRemaining };
    return readings;
  }
  const weekly = isRuntimeRecord(payload.weeklyTokenLimit) ? payload.weeklyTokenLimit : undefined;
  const maxCredits = weekly ? stringValue(weekly.maxCredits) : undefined;
  const remainingCredits = weekly ? stringValue(weekly.remainingCredits) : undefined;
  if (maxCredits && remainingCredits) {
    const weeklyCapacity = currencyValue(maxCredits);
    if (weeklyCapacity > 0) {
      readings.weekly = {
        capacity: weeklyCapacity,
        remaining: currencyValue(remainingCredits),
      };
    }
  }
  return readings;
}

export function refillPace(
  current: RefillReading | undefined,
  previous: RefillReading | undefined,
  elapsedMs: number,
): UsageWindow["pace"] {
  if (!current || !previous) return undefined;
  if (previous.capacity !== current.capacity) return undefined;
  if (!Number.isFinite(elapsedMs) || elapsedMs < MIN_PACE_INTERVAL_MS) return undefined;
  return current.remaining < previous.remaining
    ? { health: "over", label: "spending faster than it refills" }
    : { health: "under", label: "refill keeping up" };
}

type UsageRecord = Record<string, RuntimeValue>;

function withPace(window: UsageWindow, pace: UsageWindow["pace"]): UsageWindow {
  if (pace) window.pace = pace;
  return window;
}

function planWeeklyWindow(plan: UsageRecord, planRemaining: number): UsageWindow {
  const regenPercent = numberValue(plan.nextRegenPercent);
  return {
    label: "Weekly",
    percent: clampPercent(100 - planRemaining),
    qualifier: "used",
    eventAt: dateValue(plan.nextRegenAt),
    eventLabel:
      regenPercent === undefined ? "regenerates" : `regenerates ${formatNumber(regenPercent, 0)}%`,
  };
}

function creditRegenLabel(weekly: UsageRecord): string {
  const nextRegenCredits = stringValue(weekly.nextRegenCredits);
  if (!nextRegenCredits) return "regenerates";
  const maxCredits = stringValue(weekly.maxCredits);
  const regenPercent = maxCredits
    ? (currencyValue(nextRegenCredits) / currencyValue(maxCredits)) * 100
    : undefined;
  const share =
    regenPercent !== undefined && Number.isFinite(regenPercent)
      ? ` ${formatNumber(regenPercent, 0)}%`
      : "";
  return `regenerates${share} (${nextRegenCredits})`;
}

function creditWeeklyWindow(weekly: UsageRecord, remainingPercent: number): UsageWindow {
  return {
    label: "Weekly credits",
    percent: clampPercent(100 - remainingPercent),
    qualifier: "used",
    eventAt: dateValue(weekly.nextRegenAt),
    eventLabel: creditRegenLabel(weekly),
    detail: remainingCreditsDetail(weekly.remainingCredits),
  };
}

export function normalizeSyntheticUsage(
  payload: RuntimeValue,
  previous?: { payload: RuntimeValue; storedAt: number },
  payloadAt = Date.now(),
): ProviderUsage {
  if (!isRuntimeRecord(payload)) throw new Error("Unexpected response");
  const readings = syntheticReadings(payload);
  const priorReadings = previous ? syntheticReadings(previous.payload) : {};
  const elapsedMs = previous ? payloadAt - previous.storedAt : Number.NaN;
  const pace = refillPace(readings.weekly, priorReadings.weekly, elapsedMs);

  const plan = isRuntimeRecord(payload.planWeeklyLimit) ? payload.planWeeklyLimit : undefined;
  const planRemaining = plan ? numberValue(plan.percentRemaining) : undefined;
  if (plan && planRemaining !== undefined) {
    return { name: "Synthetic", windows: [withPace(planWeeklyWindow(plan, planRemaining), pace)] };
  }

  const weekly = isRuntimeRecord(payload.weeklyTokenLimit) ? payload.weeklyTokenLimit : undefined;
  const remainingPercent = weekly ? numberValue(weekly.percentRemaining) : undefined;
  if (!weekly || remainingPercent === undefined) return { name: "Synthetic", windows: [] };
  return {
    name: "Synthetic",
    windows: [withPace(creditWeeklyWindow(weekly, remainingPercent), pace)],
  };
}

export async function readSyntheticUsage(
  token: string,
  cache: UsageCache = usageCache,
): Promise<ProviderUsage> {
  const usage = await cache.request(
    `synthetic:usage:${identityKey(token)}`,
    () => fetchUsageJson("https://api.synthetic.new/v2/quotas", token, {}),
    USAGE_POLICY,
  );
  return withCacheNote(
    normalizeSyntheticUsage(usage.payload, usage.previous, usage.payloadAt),
    usage,
  );
}

export async function syntheticUsage(
  ctx: ExtensionContext,
  cache: UsageCache,
): Promise<ProviderUsage | undefined> {
  const token = await providerToken(ctx, "synthetic");
  if (!token) return undefined;
  return readSyntheticUsage(token, cache);
}

export const syntheticUsageProviderAdapter: UsageProviderAdapter = {
  id: "synthetic",
  displayName: "Synthetic",
  order: 50,
  providerIds: ["synthetic"],
  readUsage: syntheticUsage,
  readSnapshot: async (ctx, _provider, cache) => {
    const token = await providerToken(ctx, "synthetic");
    if (!token) return undefined;
    return readSyntheticUsage(token, cache);
  },
  resolveAccountId: async (ctx) => {
    const token = await providerToken(ctx, "synthetic");
    return token ? identityKey(token) : undefined;
  },
};
