import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  resolveSyntheticClientOptions,
  SyntheticClient,
  type SyntheticUtilityApiConfig,
} from "../../src/client/index.ts";
import { ensureSyntheticConfig } from "../../src/config-state.ts";
import type { QuotasResult } from "../../src/types/quotas.ts";
import { QuotasComponent } from "./components/quotas-display.ts";

const MISSING_AUTH_MESSAGE =
  "Synthetic quotas requires a Synthetic subscription or an unauthenticated proxy. Add credentials to ~/.pi/agent/auth.json, set SYNTHETIC_API_KEY, or disable proxy auth in /preferences -> Model -> Providers -> Synthetic (/preferences providers).";

async function buildQuotasClient(
  config: SyntheticUtilityApiConfig,
  getApiKey: () => Promise<string | undefined>,
): Promise<SyntheticClient | undefined> {
  const options = await resolveSyntheticClientOptions(config, getApiKey);
  if (!options) return undefined;

  return new SyntheticClient(options);
}

interface QuotasClient {
  quotas(options?: { signal?: AbortSignal }): Promise<QuotasResult>;
}

export interface QuotasCommandDependencies {
  ensureConfig: typeof ensureSyntheticConfig;
  buildClient: (
    config: SyntheticUtilityApiConfig,
    getApiKey: () => Promise<string | undefined>,
  ) => Promise<QuotasClient | undefined>;
}

const DEFAULT_DEPENDENCIES: QuotasCommandDependencies = {
  ensureConfig: ensureSyntheticConfig,
  buildClient: buildQuotasClient,
};

async function resolveQuotasClient(
  ctx: ExtensionCommandContext,
  isCurrent: () => boolean,
  dependencies: QuotasCommandDependencies,
): Promise<QuotasClient | undefined> {
  const config = await dependencies.ensureConfig();
  if (!isCurrent()) return undefined;
  if (!config.quotasCommand) {
    ctx.ui.notify(
      "Synthetic quotas command is disabled. Restart Pi to unload the command after re-enabling or disabling it.",
      "warning",
    );
    return undefined;
  }
  const client = await dependencies.buildClient(config, async () => {
    if (!isCurrent()) return undefined;
    return ctx.modelRegistry.getApiKeyForProvider("synthetic");
  });
  if (!isCurrent()) return undefined;
  if (!client) {
    ctx.ui.notify(MISSING_AUTH_MESSAGE, "warning");
    return undefined;
  }
  return client;
}

function showQuotasOverlay(
  ctx: ExtensionCommandContext,
  isCurrent: () => boolean,
  quotasClient: QuotasClient,
): Promise<null | undefined> {
  const ui = ctx.ui;
  const custom = ui.custom.bind(ui);
  return custom<null>((tui, theme, _kb, done) => {
    const controller = new AbortController();
    const component = new QuotasComponent(
      theme,
      tui,
      () => {
        controller.abort();
        done(null);
      },
      () => {
        component.setState({ type: "loading" });
        tui.requestRender();
        void loadQuotas();
      },
    );

    async function loadQuotas(): Promise<void> {
      const fetchResult = await quotasClient.quotas({
        signal: controller.signal,
      });
      if (!isCurrent() || controller.signal.aborted) return;
      if (fetchResult.success) {
        component.setState({
          type: "loaded",
          quotas: fetchResult.data.quotas,
        });
      } else {
        component.setState({
          type: "error",
          message: fetchResult.error.message,
        });
      }
      tui.requestRender();
    }

    void loadQuotas();

    return {
      render: (width: number) => component.render(width),
      invalidate: () => {
        component.invalidate();
      },
      handleInput: (data: string) => {
        component.handleInput(data);
      },
      dispose: () => {
        controller.abort();
        component.destroy();
      },
    };
  });
}

async function reportQuotasInline(
  ctx: ExtensionCommandContext,
  isCurrent: () => boolean,
  quotasClient: QuotasClient,
): Promise<void> {
  const fetchResult = await quotasClient.quotas();
  if (!isCurrent()) return;
  if (!fetchResult.success) {
    ctx.ui.notify(JSON.stringify({ error: fetchResult.error.message }), "error");
    return;
  }
  ctx.ui.notify(JSON.stringify(fetchResult.data.quotas), "info");
}

export async function handleQuotasCommand(
  _args: string,
  ctx: ExtensionCommandContext,
  isCurrent: () => boolean,
  dependencies: QuotasCommandDependencies = DEFAULT_DEPENDENCIES,
): Promise<void> {
  if (!isCurrent()) return;
  const quotasClient = await resolveQuotasClient(ctx, isCurrent, dependencies);
  if (!quotasClient) return;
  const result = await showQuotasOverlay(ctx, isCurrent, quotasClient);
  if (!isCurrent()) return;
  if (result === undefined) await reportQuotasInline(ctx, isCurrent, quotasClient);
}
