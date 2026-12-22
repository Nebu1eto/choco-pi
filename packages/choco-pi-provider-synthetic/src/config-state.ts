import { compile } from "@earendil-works/pi-schema";
import { readGlobalSlot, writeGlobalSlot } from "@choco-pi/shared/symbols";
import type { ResolvedSyntheticConfig } from "./config.ts";
import { ResolvedSyntheticConfigSchema } from "./config-events.ts";

const SYNTHETIC_CONFIG_STATE_KEY = Symbol.for("choco-pi.provider-synthetic.config-state");

const isResolvedSyntheticConfig = compile(ResolvedSyntheticConfigSchema).check;
let loadingPromise: Promise<ResolvedSyntheticConfig> | undefined;

export function getSyntheticConfigState(): ResolvedSyntheticConfig | undefined {
  const published = readGlobalSlot(SYNTHETIC_CONFIG_STATE_KEY);
  return isResolvedSyntheticConfig(published) ? published : undefined;
}

export function publishSyntheticConfig(config: ResolvedSyntheticConfig): void {
  writeGlobalSlot(SYNTHETIC_CONFIG_STATE_KEY, config);
}

export async function ensureSyntheticConfig(): Promise<ResolvedSyntheticConfig> {
  const current = getSyntheticConfigState();
  if (current) return current;

  loadingPromise ??= (async () => {
    const [{ getAgentDir }, { loadSyntheticConfig, migrateLegacySyntheticSettings }] =
      await Promise.all([import("@earendil-works/pi-coding-agent"), import("./settings-store.ts")]);
    const agentDir = getAgentDir();
    await migrateLegacySyntheticSettings(agentDir);
    const { config } = await loadSyntheticConfig(agentDir);
    const published = getSyntheticConfigState();
    if (published) return published;
    publishSyntheticConfig(config);
    return config;
  })();

  return loadingPromise;
}
