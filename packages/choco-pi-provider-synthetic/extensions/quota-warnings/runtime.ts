import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  SYNTHETIC_CONFIG_UPDATED_EVENT,
  SYNTHETIC_EXTENSIONS_REGISTER_EVENT,
  SYNTHETIC_EXTENSIONS_REQUEST_EVENT,
  isSyntheticConfigUpdatedPayload,
} from "../../src/config-events.ts";
import { ensureSyntheticConfig, publishSyntheticConfig } from "../../src/config-state.ts";
import { QuotaHistory } from "../../src/services/quota-history.ts";
import { QuotaWarningNotifier } from "../../src/services/quota-warnings.ts";
import {
  SYNTHETIC_QUOTAS_UPDATED_EVENT,
  type SyntheticQuotasSnapshotPayload,
  isSyntheticQuotasUpdatedPayload,
} from "../../src/types/quotas.ts";
import { buildProjectionHints } from "../../src/utils/quotas-projection.ts";
import { readQuotas, requestQuotas } from "../_shared/quota-events.ts";

export interface QuotaWarningsDependencies {
  ensureConfig: typeof ensureSyntheticConfig;
  publishConfig: typeof publishSyntheticConfig;
  createHistory: () => Pick<QuotaHistory, "initialize" | "record" | "getSnapshots" | "flush">;
  createNotifier: () => Pick<QuotaWarningNotifier, "evaluate" | "clearAlertState">;
  buildProjections: typeof buildProjectionHints;
  read: typeof readQuotas;
  request: typeof requestQuotas;
}

const DEFAULT_DEPENDENCIES: QuotaWarningsDependencies = {
  ensureConfig: ensureSyntheticConfig,
  publishConfig: publishSyntheticConfig,
  createHistory: () => new QuotaHistory(),
  createNotifier: () => new QuotaWarningNotifier(),
  buildProjections: buildProjectionHints,
  read: readQuotas,
  request: requestQuotas,
};

type SyntheticConfig = Awaited<ReturnType<typeof ensureSyntheticConfig>>;

class QuotaWarningsRuntime {
  private readonly pi: ExtensionAPI;
  private readonly dependencies: QuotaWarningsDependencies;
  private readonly notifier: ReturnType<QuotaWarningsDependencies["createNotifier"]>;
  private readonly history: ReturnType<QuotaWarningsDependencies["createHistory"]>;
  private enabled: boolean;
  private generation = 0;
  private activeGeneration: number | undefined;
  private historyReady: Promise<void> = Promise.resolve();

  constructor(pi: ExtensionAPI, dependencies: QuotaWarningsDependencies, enabled: boolean) {
    this.pi = pi;
    this.dependencies = dependencies;
    this.enabled = enabled;
    this.notifier = dependencies.createNotifier();
    this.history = dependencies.createHistory();
  }

  async initialize(): Promise<void> {
    if (!this.enabled) return;
    this.historyReady = this.history.initialize();
    await this.historyReady;
  }

  private isCurrent(capturedGeneration: number): boolean {
    return this.activeGeneration === capturedGeneration;
  }

  private async evaluateSnapshot(
    snapshot: SyntheticQuotasSnapshotPayload,
    ctx: ExtensionContext,
    capturedGeneration: number,
  ): Promise<void> {
    await this.historyReady;
    if (!this.isCurrent(capturedGeneration)) return;
    if (!this.enabled || ctx.model?.provider !== "synthetic") return;
    this.history.record(snapshot);
    const projections = this.dependencies.buildProjections(this.history.getSnapshots());
    this.notifier.evaluate(
      snapshot.quotas,
      (message, level) => {
        if (!this.isCurrent(capturedGeneration)) return;
        ctx.ui.notify(message, level);
      },
      projections,
    );
  }

  private evaluateLater(
    snapshot: SyntheticQuotasSnapshotPayload,
    ctx: ExtensionContext,
    capturedGeneration: number,
  ): void {
    this.evaluateSnapshot(snapshot, ctx, capturedGeneration).catch(() => undefined);
  }

  evaluateFromStoreOrRefresh(ctx: ExtensionContext): void {
    const capturedGeneration = this.activeGeneration;
    if (capturedGeneration === undefined || !this.isCurrent(capturedGeneration)) return;
    if (!this.enabled || ctx.model?.provider !== "synthetic") return;
    this.dependencies.read(this.pi, (snapshot) => {
      if (!this.isCurrent(capturedGeneration)) return;
      if (snapshot) {
        this.evaluateLater(snapshot, ctx, capturedGeneration);
        return;
      }
      this.dependencies.request(this.pi, (refreshed) => {
        if (!this.isCurrent(capturedGeneration) || !refreshed) return;
        this.evaluateLater(refreshed, ctx, capturedGeneration);
      });
    });
  }

  private onQuotasUpdated(snapshot: SyntheticQuotasSnapshotPayload): void {
    if (!this.enabled) return;
    this.historyReady
      .then(() => {
        if (this.enabled) this.history.record(snapshot);
      })
      .catch(() => undefined);
  }

  private onConfigUpdated(config: SyntheticConfig): void {
    const wasEnabled = this.enabled;
    this.enabled = config.quotaWarnings;
    this.dependencies.publishConfig(config);
    if (wasEnabled === this.enabled) return;
    this.notifier.clearAlertState();
    if (this.enabled) this.historyReady = this.history.initialize();
  }

  register(): void {
    const pi = this.pi;
    pi.events.on(SYNTHETIC_QUOTAS_UPDATED_EVENT, (data) => {
      if (!isSyntheticQuotasUpdatedPayload(data)) return;
      this.onQuotasUpdated(data);
    });
    pi.events.on(SYNTHETIC_CONFIG_UPDATED_EVENT, (data) => {
      if (!isSyntheticConfigUpdatedPayload(data)) return;
      this.onConfigUpdated(data.config);
    });
    pi.on("session_start", (_event, ctx) => {
      this.activeGeneration = ++this.generation;
      this.evaluateFromStoreOrRefresh(ctx);
    });
    pi.on("model_select", (_event, ctx) => {
      this.evaluateFromStoreOrRefresh(ctx);
    });
    pi.on("agent_end", (_event, ctx) => {
      this.evaluateFromStoreOrRefresh(ctx);
    });
    pi.on("turn_end", (_event, ctx) => {
      this.evaluateFromStoreOrRefresh(ctx);
    });
    pi.on("session_before_switch", async () => {
      await this.history.flush();
    });
    pi.on("session_shutdown", async () => {
      this.generation += 1;
      this.activeGeneration = undefined;
      await this.history.flush();
    });
    pi.events.on(SYNTHETIC_EXTENSIONS_REQUEST_EVENT, () => {
      pi.events.emit(SYNTHETIC_EXTENSIONS_REGISTER_EVENT, {
        feature: "quotaWarnings",
      });
    });
  }
}

export async function activateQuotaWarnings(
  pi: ExtensionAPI,
  dependencies: QuotaWarningsDependencies = DEFAULT_DEPENDENCIES,
): Promise<void> {
  const enabled = (await dependencies.ensureConfig()).quotaWarnings;
  const runtime = new QuotaWarningsRuntime(pi, dependencies, enabled);
  await runtime.initialize();
  runtime.register();
}

export default activateQuotaWarnings;
