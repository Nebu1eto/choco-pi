import type {
  AgentSession,
  BuildSystemPromptOptions,
  CacheWarmingMode,
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import type { CacheWarmingInfo } from "../../session-status.ts";
import { readGlobalSlot } from "@choco-pi/shared/symbols";
import { writeGlobalSlot } from "../global-slots.ts";
import { isFunction, isRuntimeRecord, type RuntimeValue } from "../runtime-values.ts";
import { sessionsRoots } from "../stats/report.ts";

export type ToolInventory = Pick<ExtensionAPI, "getAllTools" | "getActiveTools"> &
  Partial<Pick<ExtensionAPI, "getMcpServers" | "getSettings">>;

const TOOL_INVENTORY_KEY: unique symbol = Symbol.for("choco-pi.status.tool-inventory");
const CACHE_WARMING_SOURCE_KEY: unique symbol = Symbol.for("choco-pi.status.cache-warming-source");

export type CacheWarmingSource = {
  readonly session: Pick<AgentSession, "cacheWarmingStatus">;
  readonly settingsManager: { getCacheWarmingMode(): CacheWarmingMode };
};

function isOptionalFunction(value: RuntimeValue): boolean {
  return value === undefined || isFunction(value);
}

function isCacheWarmingSource(value: RuntimeValue): value is CacheWarmingSource {
  return (
    isRuntimeRecord(value) &&
    isRuntimeRecord(value.session) &&
    isRuntimeRecord(value.settingsManager) &&
    isFunction(value.settingsManager.getCacheWarmingMode)
  );
}

function isToolInventory(value: RuntimeValue): value is ToolInventory {
  return (
    isRuntimeRecord(value) &&
    isFunction(value.getAllTools) &&
    isFunction(value.getActiveTools) &&
    isOptionalFunction(value.getMcpServers) &&
    isOptionalFunction(value.getSettings)
  );
}

export function setCacheWarmingSource(source: CacheWarmingSource): void {
  writeGlobalSlot(CACHE_WARMING_SOURCE_KEY, source);
}

export function currentCacheWarming(): CacheWarmingInfo | undefined {
  const source = readGlobalSlot(CACHE_WARMING_SOURCE_KEY);
  if (!isCacheWarmingSource(source)) return undefined;
  return {
    mode: source.settingsManager.getCacheWarmingMode(),
    status: source.session.cacheWarmingStatus,
  };
}

export function getToolInventory(): ToolInventory | undefined {
  const inventory = readGlobalSlot(TOOL_INVENTORY_KEY);
  return isToolInventory(inventory) ? inventory : undefined;
}

export function setToolInventory(inventory: ToolInventory): void {
  writeGlobalSlot(TOOL_INVENTORY_KEY, inventory);
}

export function statsRoots(): string[] {
  return sessionsRoots(getToolInventory()?.getSettings?.().sessionDir);
}

export function registeredMcpNames(): string[] {
  return (
    getToolInventory()
      ?.getMcpServers?.()
      .filter((server) => server.config.enabled !== false)
      .map((server) => server.name) ?? []
  );
}

export type PromptOptionsSource = { sessionId: string; read: () => BuildSystemPromptOptions };
let latestPromptOptions: PromptOptionsSource | undefined;

export function getLatestPromptOptions(): PromptOptionsSource | undefined {
  return latestPromptOptions;
}

export function setLatestPromptOptions(source: PromptOptionsSource): void {
  latestPromptOptions = source;
}

export function rememberPromptOptions(ctx: ExtensionCommandContext, sessionId: string): void {
  latestPromptOptions = { sessionId, read: () => ctx.getSystemPromptOptions() };
}

const openDialogs = new Set<() => void>();

export function registerDialogClose(close: () => void): () => void {
  openDialogs.add(close);
  return () => openDialogs.delete(close);
}

export function closeOpenDialogs(): void {
  for (const close of openDialogs) close();
}
