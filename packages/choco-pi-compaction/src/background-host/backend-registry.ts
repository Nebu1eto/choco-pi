import type {
  ExtensionContext,
  SessionBeforeCompactEvent,
  SessionBeforeCompactResult,
} from "@earendil-works/pi-coding-agent";

import type { BackendFactory, BackgroundCompactionSettings } from "../background/contract.ts";
import {
  ANTHROPIC_BACKEND_SETTING_ID,
  CODEX_BACKEND_SETTING_ID,
  isBackendEnabled,
  TEXT_BACKEND_SETTING_ID,
  XAI_BACKEND_SETTING_ID,
} from "../background/settings.ts";
import {
  isFunction,
  isNonEmptyString,
  isOptional,
  isRuntimeRecord,
  readProperty,
  type RuntimeValue,
} from "../guards.ts";

/** Global symbol key for external compaction backend registrations across jiti `moduleCache: false` boundaries. */
export const COMPACTION_BACKENDS_SYMBOL = Symbol.for("choco-pi:compaction-backends/v1");

const BUILT_IN_BACKEND_IDS: ReadonlySet<string> = new Set([
  TEXT_BACKEND_SETTING_ID,
  ANTHROPIC_BACKEND_SETTING_ID,
  CODEX_BACKEND_SETTING_ID,
  XAI_BACKEND_SETTING_ID,
]);

/** Handler signature for intercepting foreground `session_before_compact` events. */
export type ForegroundCompactHandler = (
  event: SessionBeforeCompactEvent,
  ctx: ExtensionContext,
) => Promise<SessionBeforeCompactResult | undefined>;

/** External compaction backend contract supplying a background factory, enablement predicate, or foreground hook. */
export interface CompactionBackendProvider {
  readonly id: string;
  readonly backendFactory?: BackendFactory;
  readonly enabled?: (settings: Readonly<BackgroundCompactionSettings>) => boolean;
  readonly foregroundCompact?: ForegroundCompactHandler;
}

type ProviderTable = Map<string, CompactionBackendProvider[]>;

function isProvider<T>(value: T): value is T & CompactionBackendProvider {
  return (
    isRuntimeRecord(value) &&
    isNonEmptyString(readProperty(value, "id")) &&
    isOptional(readProperty(value, "backendFactory"), isFunction) &&
    isOptional(readProperty(value, "enabled"), isFunction) &&
    isOptional(readProperty(value, "foregroundCompact"), isFunction)
  );
}

function isProviderTable<T>(value: T): value is T & ProviderTable {
  if (!(value instanceof Map)) return false;
  for (const [id, providers] of value) {
    if (!isNonEmptyString(id) || !Array.isArray(providers)) return false;
    if (!providers.every((provider: RuntimeValue) => isProvider(provider) && provider.id === id)) {
      return false;
    }
  }
  return true;
}

function providerTable(): ProviderTable {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, COMPACTION_BACKENDS_SYMBOL);
  const found: unknown = descriptor?.value;
  if (isProviderTable(found)) return found;
  if (descriptor !== undefined) throw new Error("Invalid compaction backend provider table");
  const table: ProviderTable = new Map();
  Object.defineProperty(globalThis, COMPACTION_BACKENDS_SYMBOL, {
    value: table,
    configurable: true,
  });
  return table;
}

/** Registers a non-built-in compaction backend provider in the `globalThis` table and returns a disposer. */
export function registerCompactionBackendProvider(provider: CompactionBackendProvider): () => void {
  if (provider.id.trim().length === 0) {
    throw new Error("Compaction backend id must not be empty");
  }
  if (BUILT_IN_BACKEND_IDS.has(provider.id)) {
    throw new Error(`Compaction backend id ${provider.id} is built in`);
  }
  const table = providerTable();
  table.set(provider.id, [...(table.get(provider.id) ?? []), provider]);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    const current = table.get(provider.id);
    if (current === undefined) return;
    const index = current.lastIndexOf(provider);
    if (index === -1) return;
    const remaining = current.toSpliced(index, 1);
    if (remaining.length === 0) table.delete(provider.id);
    else table.set(provider.id, remaining);
  };
}

/** Returns the newest registered provider per non-built-in backend id. */
export function compactionBackendProviders(): readonly CompactionBackendProvider[] {
  const providers: CompactionBackendProvider[] = [];
  for (const [id, registrations] of providerTable()) {
    const newest = registrations.at(-1);
    if (newest !== undefined && !BUILT_IN_BACKEND_IDS.has(id)) providers.push(newest);
  }
  return providers;
}

/** Finds the active external backend provider with a `backendFactory` for `id`. */
export function registeredBackendProvider(id: string): CompactionBackendProvider | undefined {
  return compactionBackendProviders().find(
    (provider) => provider.id === id && provider.backendFactory !== undefined,
  );
}

export function isCompactionBackendEnabled(
  id: string,
  settings: Readonly<BackgroundCompactionSettings>,
): boolean {
  if (isBackendEnabled(id, settings)) return true;
  if (!settings.enabled || BUILT_IN_BACKEND_IDS.has(id)) return false;
  const provider = registeredBackendProvider(id);
  if (provider === undefined) return false;
  return provider.enabled === undefined || provider.enabled(settings);
}

export function registeredForegroundHandlers(): readonly ForegroundCompactHandler[] {
  const handlers: ForegroundCompactHandler[] = [];
  for (const provider of compactionBackendProviders()) {
    if (provider.foregroundCompact !== undefined) handlers.push(provider.foregroundCompact);
  }
  return handlers;
}

export async function firstForegroundAnswer<Event, Context, Answer>(
  handlers: readonly ((event: Event, ctx: Context) => Promise<Answer | undefined>)[],
  event: Event,
  ctx: Context,
): Promise<Answer | undefined> {
  for (const handler of handlers) {
    const answer = await handler(event, ctx);
    if (answer !== undefined) return answer;
  }
  return undefined;
}
