export const DAYBREAK_ENTITLEMENT_TTL_MS = 10 * 60_000;
export const DAYBREAK_FAILURE_TTL_MS = 60_000;
export const DAYBREAK_CACHE_MAX_ENTRIES = 64;

export type DaybreakLookupCredentials = Readonly<{
  apiKey: string;
  headers: Readonly<Record<string, string | null>> | undefined;
  modelHeaders: Readonly<Record<string, string>> | undefined;
}>;

export type DaybreakAccount = Readonly<{ key: string; accountId: string; url: string }>;
