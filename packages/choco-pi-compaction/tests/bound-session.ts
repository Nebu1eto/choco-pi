import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  InMemoryCredentialStore,
  InMemoryModelsStore,
  type Api,
  type JsonObject,
  type Model,
  type RetryPolicy,
} from "@earendil-works/pi-ai";
import {
  type AgentSession,
  createAgentSession,
  DefaultResourceLoader,
  type InlineExtension,
  ModelRuntime,
  type SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

export const NO_RETRY_POLICY: RetryPolicy = {
  enabled: false,
  maxRetries: 0,
  baseDelayMs: 0,
  maxAgentDelayMs: 0,
};

const LANE_SIDECAR_DEFAULTS = {
  enabled: true,
  text: true,
  anthropicNative: true,
  prepareAt: 0.99,
  hysteresis: 0,
  reserveTokens: 0,
  retryBaseMs: 0,
  cooldownMs: 0,
  timeoutMs: 20_000,
  maxOutputTokens: 1_000,
} as const;

export async function writeLaneSidecar(dir: string, overrides: JsonObject = {}): Promise<string> {
  const sidecar = join(dir, "background-compaction.json");
  await writeFile(sidecar, JSON.stringify({ ...LANE_SIDECAR_DEFAULTS, ...overrides }));
  return sidecar;
}

export function createOfflineModelRuntime(): Promise<ModelRuntime> {
  return ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsStore: new InMemoryModelsStore(),
    allowModelNetwork: false,
    refreshOnCreate: false,
    modelsPath: null,
  });
}

export function registerSealedAnthropic(
  runtime: ModelRuntime,
  apiKey: string,
  models: Model<"anthropic-messages">[],
  provider = "anthropic",
): void {
  runtime.registerProvider(provider, {
    api: "anthropic-messages",
    apiKey,
    models,
    streamSimple: () => {
      throw new Error("unwrapped provider stream used");
    },
  });
}

export function quietCompactionSettings(keepRecentTokens = 1): SettingsManager {
  return SettingsManager.inMemory({
    compaction: { enabled: false, keepRecentTokens, reserveTokens: 16_384 },
    retry: { enabled: false },
  });
}

export function recordNotices(notices: string[]): InlineExtension {
  return (pi) => {
    pi.on("session_start", (_event, ctx) => {
      ctx.ui.notify = (message) => {
        notices.push(message);
      };
    });
  };
}

export interface BoundSessionOptions {
  readonly dir: string;
  readonly model: Model<Api>;
  readonly runtime: ModelRuntime;
  readonly settings: SettingsManager;
  readonly manager: SessionManager;
  readonly extensions: readonly InlineExtension[];
}

export async function startBoundSession(options: BoundSessionOptions): Promise<AgentSession> {
  const { dir, settings } = options;
  const loader = new DefaultResourceLoader({
    cwd: dir,
    agentDir: dir,
    settingsManager: settings,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [...options.extensions],
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd: dir,
    agentDir: dir,
    model: options.model,
    modelRuntime: options.runtime,
    resourceLoader: loader,
    sessionManager: options.manager,
    settingsManager: settings,
    noTools: "builtin",
  });
  await session.bindExtensions({});
  return session;
}
