import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CacheDiagnosticsMode } from "../adapter/activation/config.ts";
import type { CodexDiagnosticsSink } from "../providers/openai-codex/types.ts";

interface ActiveCodexDiagnostics {
  key: string;
  runtime: {
    record: CodexDiagnosticsSink;
    shutdown(): Promise<void>;
  };
  sink: CodexDiagnosticsSink;
}

export interface LazyCodexDiagnostics {
  configure(options: {
    mode: CacheDiagnosticsMode;
    active: boolean;
    ctx: ExtensionContext;
    agentDir: string;
    announceLog?: boolean | undefined;
  }): Promise<void>;
  sink(): CodexDiagnosticsSink | undefined;
  shutdown(): Promise<void>;
}

type LazyDiagnosticsOptions = Parameters<LazyCodexDiagnostics["configure"]>[0];

export function createLazyCodexDiagnostics(): LazyCodexDiagnostics {
  let active: ActiveCodexDiagnostics | undefined;
  let stopInFlight: Promise<void> | undefined;
  let generation = 0;

  const stopActive = (): Promise<void> => {
    const previous = active;
    active = undefined;
    if (!previous) return stopInFlight ?? Promise.resolve();
    const current = (stopInFlight ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => previous.runtime.shutdown());
    stopInFlight = current;
    void current
      .finally(() => {
        if (stopInFlight === current) stopInFlight = undefined;
      })
      .catch(() => undefined);
    return current;
  };
  const stopForReconfigure = async (ctx: ExtensionContext) => {
    try {
      await stopActive();
    } catch (error) {
      warnQuietly(
        ctx,
        `Could not close the previous Codex cache log: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  return {
    async configure(options) {
      const key = diagnosticsKey(options);
      if (active?.key === key && options.active) return;
      const currentGeneration = ++generation;
      const isCurrent = () => generation === currentGeneration;
      const mode = options.mode;
      if (mode === "off" || !options.active) {
        await stopForReconfigure(options.ctx);
        return;
      }
      const module = await import("./runtime.ts");
      if (!isCurrent()) return;
      await stopForReconfigure(options.ctx);
      if (!isCurrent()) return;
      const next = await module.createCodexDiagnosticsRuntime({ ...options, mode });
      if (!isCurrent()) {
        await next.shutdown();
        return;
      }
      const sink = createGuardedSink(
        options.ctx,
        next,
        () => isCurrent() && active?.runtime === next,
      );
      active = { key, runtime: next, sink };
    },
    sink() {
      return active?.sink;
    },
    async shutdown() {
      generation++;
      await stopActive();
    },
  };
}

function diagnosticsKey(options: LazyDiagnosticsOptions): string {
  const model = options.ctx.model;
  return JSON.stringify([
    options.mode,
    options.ctx.sessionManager.getSessionId(),
    model?.provider,
    model?.id,
    model?.api,
    model?.baseUrl,
  ]);
}

function createGuardedSink(
  ctx: ExtensionContext,
  runtime: ActiveCodexDiagnostics["runtime"],
  isLive: () => boolean,
): CodexDiagnosticsSink {
  let sinkFailed = false;
  return (event) => {
    if (sinkFailed || !isLive()) return;
    try {
      runtime.record(event);
    } catch (error) {
      sinkFailed = true;
      warnQuietly(
        ctx,
        `Codex cache diagnostics stopped: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
}

function warnQuietly(ctx: ExtensionContext, message: string): void {
  try {
    ctx.ui.notify(message, "warning");
  } catch {}
}
