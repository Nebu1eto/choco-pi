import { readGlobalSlot } from "@choco-pi/shared/symbols";
import { writeGlobalSlot } from "../global-slots.ts";
import {
  isFunction,
  isRuntimeRecord,
  isNumber,
  isRuntimeMap,
  isString,
  type RuntimeValue,
} from "../runtime-values.ts";
import type { UsageProviderAdapter } from "./types.ts";

export const USAGE_PROVIDER_REGISTRY_SYMBOL = Symbol.for("choco-pi:usage-providers/v1");

function isUsageProviderAdapter(value: RuntimeValue): value is UsageProviderAdapter {
  return (
    isRuntimeRecord(value) &&
    isString(value.id) &&
    isString(value.displayName) &&
    isNumber(value.order) &&
    isFunction(value.readUsage)
  );
}

function isUsageProviderMap(value: RuntimeValue): value is Map<string, UsageProviderAdapter> {
  if (!isRuntimeMap(value)) return false;
  for (const [id, adapter] of value) {
    if (!isString(id) || !isUsageProviderAdapter(adapter)) return false;
  }
  return true;
}

function getRegistryMap(): Map<string, UsageProviderAdapter> {
  const existing = readGlobalSlot(USAGE_PROVIDER_REGISTRY_SYMBOL);
  if (existing === undefined) {
    const map = new Map<string, UsageProviderAdapter>();
    writeGlobalSlot(USAGE_PROVIDER_REGISTRY_SYMBOL, map);
    return map;
  }
  if (!isUsageProviderMap(existing)) {
    throw new TypeError(
      "Usage provider registry slot must be a Map<string, UsageProviderAdapter>.",
    );
  }
  return existing;
}

export function registerUsageProvider(adapter: UsageProviderAdapter): () => void {
  const registry = getRegistryMap();
  registry.set(adapter.id, adapter);
  return () => {
    if (registry.get(adapter.id) === adapter) {
      registry.delete(adapter.id);
    }
  };
}

export function getUsageProviders(): readonly UsageProviderAdapter[] {
  const indexed = [...getRegistryMap().values()].map((adapter, index) => ({ adapter, index }));
  indexed.sort((a, b) => a.adapter.order - b.adapter.order || a.index - b.index);
  return indexed.map((entry) => entry.adapter);
}

export function findUsageProviderAdapter(providerId: string): UsageProviderAdapter | undefined {
  for (const adapter of getUsageProviders()) {
    if (adapter.providerIds?.includes(providerId) || adapter.id === providerId) {
      return adapter;
    }
  }
  return undefined;
}
