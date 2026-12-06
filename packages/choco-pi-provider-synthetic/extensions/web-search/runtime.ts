import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  SYNTHETIC_CONFIG_UPDATED_EVENT,
  SYNTHETIC_EXTENSIONS_REGISTER_EVENT,
  SYNTHETIC_EXTENSIONS_REQUEST_EVENT,
  isSyntheticConfigUpdatedPayload,
} from "../../src/config-events.ts";
import { ensureSyntheticConfig, publishSyntheticConfig } from "../../src/config-state.ts";
import {
  shouldActivateWebSearch,
  syncToolActivation,
  type WebSearchEntitlement,
} from "./activation.ts";
import { registerSyntheticWebSearchTool } from "./tool.ts";
import { hasCanonicalSearch } from "../../../choco-pi-web-search/index.ts";

type SyntheticConfig = Awaited<ReturnType<typeof ensureSyntheticConfig>>;

class WebSearchActivation {
  private readonly pi: ExtensionAPI;
  private config: SyntheticConfig;
  private entitlement: WebSearchEntitlement = "unknown";
  private getApiKey: (() => Promise<string | undefined>) | undefined;
  private quotaCheckId = 0;
  private quotaCheckController: AbortController | undefined;

  constructor(pi: ExtensionAPI, config: SyntheticConfig) {
    this.pi = pi;
    this.config = config;
  }

  syncActivation(): void {
    syncToolActivation(this.pi, shouldActivateWebSearch(this.config.webSearch, this.entitlement));
  }

  cancelQuotaCheck(): void {
    this.quotaCheckId++;
    this.quotaCheckController?.abort();
    this.quotaCheckController = undefined;
  }

  detach(): void {
    this.cancelQuotaCheck();
    this.getApiKey = undefined;
  }

  private refreshEntitlement(): void {
    this.cancelQuotaCheck();
    const checkId = this.quotaCheckId;
    const controller = new AbortController();
    this.quotaCheckController = controller;
    this.loadEntitlement(checkId, controller.signal).catch(() => undefined);
  }

  private async loadEntitlement(checkId: number, signal: AbortSignal): Promise<void> {
    const [{ resolveSyntheticClientOptions }, { SyntheticClient }, { detectBillingMode }] =
      await Promise.all([
        import("../../src/client/utility-api.ts"),
        import("../../src/client/synthetic-client.ts"),
        import("../../src/utils/quotas.ts"),
      ]);
    const options = await resolveSyntheticClientOptions(this.config, () =>
      this.getApiKey ? this.getApiKey() : Promise.resolve(undefined),
    );
    if (!options || checkId !== this.quotaCheckId) return;
    const result = await new SyntheticClient(options).quotas({ signal });
    if (checkId !== this.quotaCheckId || !result.success) return;
    this.entitlement =
      detectBillingMode(result.data.quotas) === "subscription" ? "subscription" : "pay-as-you-go";
    this.syncActivation();
  }

  private releaseToCanonicalSearch(): void {
    this.getApiKey = undefined;
    this.syncActivation();
  }

  onSessionStart(getApiKey: () => Promise<string | undefined>): void {
    this.cancelQuotaCheck();
    this.entitlement = "unknown";
    if (hasCanonicalSearch(this.pi.events)) {
      this.releaseToCanonicalSearch();
      return;
    }
    this.getApiKey = getApiKey;
    this.syncActivation();
    this.refreshEntitlement();
  }

  onConfigUpdated(nextConfig: SyntheticConfig): void {
    const config = this.config;
    const connectionChanged =
      nextConfig.proxyUrl !== config.proxyUrl ||
      nextConfig.proxyRequiresAuth !== config.proxyRequiresAuth;
    const becameEnabled = !config.webSearch && nextConfig.webSearch;
    this.config = nextConfig;
    publishSyntheticConfig(nextConfig);
    if (hasCanonicalSearch(this.pi.events)) {
      this.cancelQuotaCheck();
      this.entitlement = "unknown";
      this.releaseToCanonicalSearch();
      return;
    }
    if (connectionChanged || (becameEnabled && this.entitlement === "unknown")) {
      this.entitlement = "unknown";
      this.syncActivation();
      this.refreshEntitlement();
      return;
    }
    this.syncActivation();
  }
}

export default async function (pi: ExtensionAPI) {
  const activation = new WebSearchActivation(pi, await ensureSyntheticConfig());
  registerSyntheticWebSearchTool(pi);

  pi.on("session_start", (_event, ctx) => {
    activation.onSessionStart(() => ctx.modelRegistry.getApiKeyForProvider("synthetic"));
  });
  pi.events.on(SYNTHETIC_CONFIG_UPDATED_EVENT, (data) => {
    if (!isSyntheticConfigUpdatedPayload(data)) return;
    activation.onConfigUpdated(data.config);
  });
  pi.on("session_before_switch", () => {
    activation.detach();
  });
  pi.on("session_shutdown", () => {
    activation.detach();
  });
  pi.events.on(SYNTHETIC_EXTENSIONS_REQUEST_EVENT, () => {
    pi.events.emit(SYNTHETIC_EXTENSIONS_REGISTER_EVENT, {
      feature: "webSearch",
    });
  });
}
