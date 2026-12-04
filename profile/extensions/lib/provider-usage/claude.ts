import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isRuntimeArray, isRuntimeRecord, recordOf, type RuntimeValue } from "../runtime-values.ts";
import { fetchUsageJson, type UsageCache } from "../usage-cache.ts";
import {
  dateValue,
  numberValue,
  providerToken,
  stringValue,
  usageCache,
  withCacheNote,
} from "./helpers.ts";
import {
  clampPercent,
  DAY_SECONDS,
  HOUR_SECONDS,
  PROFILE_POLICY,
  USAGE_POLICY,
  type ProviderUsage,
  type UsageProviderAdapter,
  type UsageWindow,
} from "./types.ts";

const ANTHROPIC_HEADERS = { "anthropic-beta": "oauth-2025-04-20" };

type QuotaWindow = {
  utilization?: number;
  resets_at?: string;
};

function quotaWindow(value: RuntimeValue): QuotaWindow | undefined {
  if (!isRuntimeRecord(value)) return undefined;
  return {
    utilization: numberValue(value.utilization),
    resets_at: stringValue(value.resets_at),
  };
}

type ClaudeLimitPeriod = { label: string; windowSeconds: number; scope?: string };

function scopedWeeklyPeriod(scopeValue: RuntimeValue): ClaudeLimitPeriod {
  const scopeRecord = isRuntimeRecord(scopeValue) ? scopeValue : undefined;
  const model = scopeRecord && isRuntimeRecord(scopeRecord.model) ? scopeRecord.model : undefined;
  const name = stringValue(model?.display_name);
  return {
    label: `${name ?? "Scoped"} Weekly`,
    windowSeconds: 7 * DAY_SECONDS,
    scope: name ?? stringValue(model?.id) ?? "Scoped",
  };
}

function claudeLimitPeriod(kind: string, scopeValue: RuntimeValue): ClaudeLimitPeriod | undefined {
  if (kind === "session") return { label: "5-hours", windowSeconds: 5 * HOUR_SECONDS };
  if (kind === "weekly_all") return { label: "Weekly", windowSeconds: 7 * DAY_SECONDS };
  if (kind === "weekly_scoped") return scopedWeeklyPeriod(scopeValue);
  return undefined;
}

function structuredClaudeWindow(value: RuntimeValue): UsageWindow | undefined {
  if (!isRuntimeRecord(value)) return undefined;
  const percent = numberValue(value.percent);
  const kind = stringValue(value.kind);
  if (percent === undefined || !kind) return undefined;
  const period = claudeLimitPeriod(kind, value.scope);
  if (period === undefined) return undefined;
  const window: UsageWindow = {
    label: period.label,
    percent: clampPercent(percent),
    qualifier: "used",
    eventAt: dateValue(value.resets_at),
    eventLabel: "resets",
    windowSeconds: period.windowSeconds,
  };
  if (period.scope !== undefined) window.scope = period.scope;
  return window;
}

const CLAUDE_RATE_LIMIT_TIERS = recordOf<string, string>()({
  default_claude_pro: "Pro",
  default_claude_max_5x: "Max (5x)",
  default_claude_max_20x: "Ultra",
});

const CLAUDE_SUBSCRIPTION_LABELS = recordOf<string, string>()({
  free: "Free",
  pro: "Pro",
  max: "Max",
  team: "Team",
  enterprise: "Enterprise",
});

type ProfileRecord = Record<string, RuntimeValue>;

function teamPlanLabel(organization: ProfileRecord | undefined): string {
  const seat = organization ? (stringValue(organization.seat_tier) ?? "") : "";
  return seat.toLowerCase().includes("premium") ? "Team Premium" : "Team";
}

function rateLimitTierLabel(organization: ProfileRecord | undefined): string | undefined {
  const tier = organization ? stringValue(organization.rate_limit_tier) : undefined;
  return tier ? CLAUDE_RATE_LIMIT_TIERS[tier] : undefined;
}

function accountPlanLabel(
  account: ProfileRecord | undefined,
  fallbackSubscription: string | undefined,
): string | undefined {
  if (account?.has_claude_max === true) return "Max";
  if (account?.has_claude_pro === true) return "Pro";
  return fallbackSubscription
    ? CLAUDE_SUBSCRIPTION_LABELS[fallbackSubscription.toLowerCase()]
    : undefined;
}

export function claudePlanLabel(
  profile: RuntimeValue,
  fallbackSubscription?: string,
): string | undefined {
  const record = isRuntimeRecord(profile) ? profile : undefined;
  const organization =
    record && isRuntimeRecord(record.organization) ? record.organization : undefined;
  const account = record && isRuntimeRecord(record.account) ? record.account : undefined;
  const organizationType = organization ? stringValue(organization.organization_type) : undefined;
  if (organizationType === "claude_team") return teamPlanLabel(organization);
  if (organizationType === "claude_enterprise") return "Enterprise";
  const tierLabel = rateLimitTierLabel(organization);
  if (tierLabel) return tierLabel;
  if (organizationType?.startsWith("claude_")) {
    return CLAUDE_SUBSCRIPTION_LABELS[organizationType.slice("claude_".length)];
  }
  return accountPlanLabel(account, fallbackSubscription);
}

function extraUsageStatus(extraUsage: RuntimeValue): string | undefined {
  if (!isRuntimeRecord(extraUsage) || extraUsage.is_enabled !== true) return undefined;
  const extraPercent = numberValue(extraUsage.utilization);
  if (extraPercent === undefined) return "extra usage enabled";
  return `extra usage ${extraPercent.toFixed(0)}% used`;
}

export function normalizeClaudeUsage(payload: RuntimeValue, profile?: RuntimeValue): ProviderUsage {
  if (!isRuntimeRecord(payload)) throw new Error("Unexpected response");
  const structuredWindows = isRuntimeArray(payload.limits)
    ? payload.limits.flatMap((value) => {
        const window = structuredClaudeWindow(value);
        return window ? [window] : [];
      })
    : [];
  const definitions: Array<[string, string, number, string | undefined]> = [
    ["five_hour", "5-hours", 5 * HOUR_SECONDS, undefined],
    ["seven_day", "Weekly", 7 * DAY_SECONDS, undefined],
    ["seven_day_sonnet", "Sonnet Weekly", 7 * DAY_SECONDS, "Sonnet"],
    ["seven_day_opus", "Opus Weekly", 7 * DAY_SECONDS, "Opus"],
    ["seven_day_fable", "Fable Weekly", 7 * DAY_SECONDS, "Fable"],
  ];
  const legacyWindows = definitions.flatMap(([key, label, windowSeconds, scope]) => {
    const value = quotaWindow(payload[key]);
    if (value?.utilization === undefined) return [];
    const window: UsageWindow = {
      label,
      percent: clampPercent(value.utilization),
      qualifier: "used",
      eventAt: dateValue(value.resets_at),
      eventLabel: "resets",
      windowSeconds,
    };
    if (scope !== undefined) window.scope = scope;
    return [window];
  });
  const status = extraUsageStatus(payload.extra_usage);
  const plan = claudePlanLabel(profile, stringValue(payload.plan_type));
  return {
    name: "Claude",
    plan,
    status,
    windows: structuredWindows.length > 0 ? structuredWindows : legacyWindows,
  };
}

export async function claudeProfile(
  token: string,
  cache: UsageCache = usageCache,
): Promise<RuntimeValue> {
  try {
    const result = await cache.request(
      "anthropic:profile",
      () => fetchUsageJson("https://api.anthropic.com/api/oauth/profile", token, ANTHROPIC_HEADERS),
      PROFILE_POLICY,
    );
    return result.payload;
  } catch {
    return undefined;
  }
}

export async function readClaudeUsage(
  token: string,
  cache: UsageCache = usageCache,
): Promise<ProviderUsage> {
  const [usage, profile] = await Promise.all([
    cache.request(
      "anthropic:usage",
      () => fetchUsageJson("https://api.anthropic.com/api/oauth/usage", token, ANTHROPIC_HEADERS),
      USAGE_POLICY,
    ),
    claudeProfile(token, cache),
  ]);
  return withCacheNote(normalizeClaudeUsage(usage.payload, profile), usage);
}

export async function claudeUsage(
  ctx: ExtensionContext,
  cache: UsageCache,
): Promise<ProviderUsage | undefined> {
  const token = await providerToken(ctx, "anthropic");
  if (!token) return undefined;
  return readClaudeUsage(token, cache);
}

export const claudeUsageProviderAdapter: UsageProviderAdapter = {
  id: "anthropic",
  displayName: "Claude",
  order: 10,
  providerIds: ["anthropic"],
  readUsage: claudeUsage,
  readSnapshot: async (ctx, _provider, cache) => {
    const token = await providerToken(ctx, "anthropic");
    if (!token) return undefined;
    return readClaudeUsage(token, cache);
  },
  resolveAccountId: async (ctx, _provider, cache) => {
    const token = await providerToken(ctx, "anthropic");
    if (!token) return undefined;
    const profile = await claudeProfile(token, cache);
    const account =
      isRuntimeRecord(profile) && isRuntimeRecord(profile.account) ? profile.account : undefined;
    return account ? stringValue(account.uuid) : undefined;
  },
};
