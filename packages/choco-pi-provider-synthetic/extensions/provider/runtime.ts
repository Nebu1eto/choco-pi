import {
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { emitSyntheticConfigUpdated, type SyntheticFeatureId } from "../../src/config.ts";
import {
  SYNTHETIC_CONFIG_UPDATED_EVENT,
  SYNTHETIC_EXTENSIONS_REGISTER_EVENT,
  SYNTHETIC_EXTENSIONS_REQUEST_EVENT,
  isSyntheticConfigUpdatedPayload,
  isSyntheticExtensionsRegisterPayload,
} from "../../src/config-events.ts";
import { publishSyntheticConfig } from "../../src/config-state.ts";
import {
  registerSyntheticPreferencesProvider,
  surfaceSyntheticWriteError,
} from "../../src/preferences-section.ts";
import {
  announceLegacyProjectSyntheticFile,
  loadSyntheticConfig,
  migrateLegacySyntheticSettings,
} from "../../src/settings-store.ts";
import { type QuotaSnapshot, QuotaStore } from "../../src/services/quota-store.ts";
import {
  parseQuotaHeader,
  type QuotasResponse,
  SYNTHETIC_QUOTAS_READ_EVENT,
  SYNTHETIC_QUOTAS_REQUEST_EVENT,
  SYNTHETIC_QUOTAS_UPDATED_EVENT,
  isSyntheticQuotasReadPayload,
  isSyntheticQuotasRequestEventPayload,
  type SyntheticQuotasSnapshotPayload,
} from "../../src/types/quotas.ts";
import { SYNTHETIC_OVERFLOW_PATTERN } from "./context-overflow.ts";
import { requestQuotas } from "../_shared/quota-events.ts";

type SyntheticConfig = Awaited<ReturnType<typeof loadSyntheticConfig>>["config"];

function toSnapshotPayload(
  snapshot: QuotaSnapshot | undefined,
): SyntheticQuotasSnapshotPayload | undefined {
  if (!snapshot) return undefined;
  return {
    quotas: snapshot.quotas,
    source: snapshot.source,
    updatedAt: snapshot.updatedAt,
  };
}

function registerQuotaHeaderIngest(pi: ExtensionAPI, quotaStore: QuotaStore): void {
  pi.on("after_provider_response", (event, ctx) => {
    if (ctx.model?.provider !== "synthetic") return;
    const quotas = parseQuotaHeader(event.headers);
    if (quotas) quotaStore.ingest(quotas, "header");
  });
}

function registerOverflowRewrite(pi: ExtensionAPI): void {
  pi.on("message_end", (event) => {
    const msg = event.message;
    if (msg.role !== "assistant") return undefined;
    if (msg.stopReason !== "error") return undefined;
    if (msg.provider !== "synthetic") return undefined;

    const errorMessage = msg.errorMessage ?? "";
    if (/^429\b/.test(errorMessage)) requestQuotas(pi);
    if (errorMessage.includes("context_length_exceeded")) return undefined;
    if (!SYNTHETIC_OVERFLOW_PATTERN.test(errorMessage)) return undefined;

    return {
      message: {
        ...msg,
        errorMessage: `context_length_exceeded: ${errorMessage}`,
      },
    };
  });
}

class SyntheticProviderRuntime {
  private readonly pi: ExtensionAPI;
  private readonly agentDir: string;
  private readonly startupWarnings: readonly string[];
  private readonly quotaStore = new QuotaStore();
  private readonly loadedFeatures = new Set<SyntheticFeatureId>();
  private startupWarningsShown = false;
  private active = true;
  private generation = 0;
  private currentConfig: SyntheticConfig;
  private utilityApiProxyUrl: SyntheticConfig["proxyUrl"];
  private utilityApiProxyRequiresAuth: SyntheticConfig["proxyRequiresAuth"];
  private getApiKey: (() => Promise<string | undefined>) | undefined;
  private unregisterPreferences: ReturnType<typeof registerSyntheticPreferencesProvider>;

  constructor(
    pi: ExtensionAPI,
    agentDir: string,
    config: SyntheticConfig,
    startupWarnings: readonly string[],
  ) {
    this.pi = pi;
    this.agentDir = agentDir;
    this.startupWarnings = startupWarnings;
    this.currentConfig = config;
    this.utilityApiProxyUrl = config.proxyUrl;
    this.utilityApiProxyRequiresAuth = config.proxyRequiresAuth;
    this.unregisterPreferences = undefined;
  }

  private onConfigUpdated(config: SyntheticConfig): void {
    this.currentConfig = config;
    publishSyntheticConfig(config);
    if (
      config.proxyUrl === this.utilityApiProxyUrl &&
      config.proxyRequiresAuth === this.utilityApiProxyRequiresAuth
    )
      return;
    this.quotaStore.clear();
    this.utilityApiProxyUrl = config.proxyUrl;
    this.utilityApiProxyRequiresAuth = config.proxyRequiresAuth;
  }

  private async fetchQuotasFromAuth(): Promise<QuotasResponse | undefined> {
    const [{ resolveSyntheticClientOptions }, { SyntheticClient }] = await Promise.all([
      import("../../src/client/utility-api.ts"),
      import("../../src/client/synthetic-client.ts"),
    ]);
    const clientOptions = await resolveSyntheticClientOptions(this.currentConfig, () =>
      this.getApiKey ? this.getApiKey() : Promise.resolve(undefined),
    );
    if (!clientOptions) return undefined;
    const result = await new SyntheticClient(clientOptions).quotas();
    return result.success ? result.data.quotas : undefined;
  }

  private answerQuotasRequest(
    respond: ((payload: SyntheticQuotasSnapshotPayload | undefined) => void) | null | undefined,
  ): void {
    void this.quotaStore
      .refreshFromApi(() => this.fetchQuotasFromAuth())
      .then((snapshot) => {
        if (respond) respond(toSnapshotPayload(snapshot));
      })
      .catch((cause: unknown) => {
        console.error(`Event handler error (${SYNTHETIC_QUOTAS_REQUEST_EVENT}):`, cause);
      });
  }

  private endSession(): void {
    this.generation += 1;
    this.quotaStore.clear();
    this.getApiKey = undefined;
  }

  private async onSessionStart(ctx: ExtensionContext): Promise<void> {
    const owner = this.generation;
    const cwd = ctx.cwd;
    const hasUI = ctx.hasUI;
    this.loadedFeatures.clear();
    this.quotaStore.clear();
    this.getApiKey = () => ctx.modelRegistry.getApiKeyForProvider("synthetic");
    this.pi.events.emit(SYNTHETIC_EXTENSIONS_REQUEST_EVENT, undefined);
    emitSyntheticConfigUpdated(this.pi, this.currentConfig);
    if (!hasUI) return;
    if (!this.startupWarningsShown) {
      this.startupWarningsShown = true;
      for (const warning of this.startupWarnings) ctx.ui.notify(warning, "warning");
    }
    surfaceSyntheticWriteError(ctx);
    try {
      await announceLegacyProjectSyntheticFile(this.agentDir, cwd, {
        hasUI,
        deliver: (notice) => {
          if (!this.active || this.generation !== owner) return false;
          ctx.ui.notify(notice, "info");
          return true;
        },
      });
    } catch {
      return;
    }
  }

  private registerConfigEvents(): void {
    const pi = this.pi;
    pi.events.on(SYNTHETIC_CONFIG_UPDATED_EVENT, (data) => {
      if (!isSyntheticConfigUpdatedPayload(data)) return;
      this.onConfigUpdated(data.config);
    });
    pi.events.on(SYNTHETIC_EXTENSIONS_REGISTER_EVENT, (data) => {
      if (!isSyntheticExtensionsRegisterPayload(data)) return;
      this.loadedFeatures.add(data.feature);
    });
    this.unregisterPreferences = registerSyntheticPreferencesProvider({
      agentDir: this.agentDir,
      getConfig: () => this.currentConfig,
      getLoadedFeatures: () => this.loadedFeatures,
      onSaved: (config) => {
        emitSyntheticConfigUpdated(pi, config);
      },
      isActive: () => this.active,
    });
  }

  private registerQuotaEvents(): void {
    const pi = this.pi;
    this.quotaStore.subscribe((snapshot) => {
      pi.events.emit(SYNTHETIC_QUOTAS_UPDATED_EVENT, {
        quotas: snapshot.quotas,
        source: snapshot.source,
        updatedAt: snapshot.updatedAt,
      });
    });
    registerQuotaHeaderIngest(pi, this.quotaStore);
    registerOverflowRewrite(pi);
    pi.events.on(SYNTHETIC_QUOTAS_REQUEST_EVENT, (data) => {
      if (!isSyntheticQuotasRequestEventPayload(data)) return;
      this.answerQuotasRequest(data?.respond);
    });
    pi.events.on(SYNTHETIC_QUOTAS_READ_EVENT, (data) => {
      if (!isSyntheticQuotasReadPayload(data)) return;
      data.respond(toSnapshotPayload(this.quotaStore.getSnapshot()));
    });
  }

  private registerSessionEvents(): void {
    const pi = this.pi;
    pi.on("session_before_switch", () => {
      this.endSession();
    });
    pi.on("session_shutdown", () => {
      this.active = false;
      this.generation += 1;
      this.unregisterPreferences?.();
      this.quotaStore.clear();
      this.getApiKey = undefined;
    });
    pi.on("session_start", (_event, ctx) => this.onSessionStart(ctx));
  }

  register(): void {
    this.registerConfigEvents();
    this.registerQuotaEvents();
    this.registerSessionEvents();
  }
}

export async function activateSyntheticProvider(
  pi: ExtensionAPI,
  registerProvider: (pi: ExtensionAPI) => void,
): Promise<void> {
  const agentDir = getAgentDir();
  const migrationWarnings = await migrateLegacySyntheticSettings(agentDir);
  const loaded = await loadSyntheticConfig(agentDir);
  const runtime = new SyntheticProviderRuntime(pi, agentDir, loaded.config, [
    ...migrationWarnings,
    ...loaded.warnings,
  ]);
  publishSyntheticConfig(loaded.config);
  registerProvider(pi);
  runtime.register();
}
