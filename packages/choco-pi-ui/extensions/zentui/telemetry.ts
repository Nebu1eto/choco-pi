import { type ExtensionContext, SettingsManager } from "@earendil-works/pi-coding-agent";
import { type BoundaryValue, isBoolean, isCallable } from "./runtime-values.ts";

export type FooterTelemetry = {
  subscription?: boolean;
  autoCompaction?: boolean;
};

type SettingsManagerLike = {
  drainErrors?: () => BoundaryValue[];
  getCompactionEnabled?: () => BoundaryValue;
};

type SettingsManagerFactory = {
  create?: (
    cwd: string,
    agentDir?: string,
    options?: { projectTrusted?: boolean },
  ) => SettingsManagerLike;
};

export type TelemetryCapabilities = {
  settingsManager?: SettingsManagerFactory;
};

function resolveSubscription(ctx: ExtensionContext): boolean | undefined {
  const model = ctx.model;
  if (!model) return undefined;
  if (model.provider === "kimi-coding") return true;

  try {
    const registry = ctx.modelRegistry;
    const resolved = registry.find(model.provider, model.id);
    if (!resolved) return undefined;
    const result: BoundaryValue = registry.isUsingOAuth(resolved);
    return isBoolean(result) ? result : undefined;
  } catch {
    return undefined;
  }
}

function resolveAutoCompaction(
  ctx: ExtensionContext,
  factory: SettingsManagerFactory | undefined,
): boolean | undefined {
  try {
    if (!isCallable(factory?.create) || !(ctx.isProjectTrusted instanceof Function)) {
      return undefined;
    }
    const trusted: BoundaryValue = ctx.isProjectTrusted();
    if (!isBoolean(trusted)) return undefined;
    const settings = factory.create(ctx.cwd, undefined, { projectTrusted: trusted });
    if (!isCallable(settings?.drainErrors) || !isCallable(settings.getCompactionEnabled)) {
      return undefined;
    }
    if (settings.drainErrors().length > 0) return undefined;
    const enabled = settings.getCompactionEnabled();
    return isBoolean(enabled) ? enabled : undefined;
  } catch {
    return undefined;
  }
}

export function resolveFooterTelemetry(
  ctx: ExtensionContext,
  capabilities: TelemetryCapabilities = {},
): FooterTelemetry {
  const settingsManager = capabilities.settingsManager ?? SettingsManager;
  return {
    subscription: resolveSubscription(ctx),
    autoCompaction: resolveAutoCompaction(ctx, settingsManager),
  };
}
