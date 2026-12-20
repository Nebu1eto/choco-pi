import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  type CodexConversionConfig,
  DEFAULT_CODEX_CONVERSION_CONFIG,
  normalizeCodexVerbosity,
  normalizeV2UserMessageRetention,
  V2_USER_MESSAGE_RETENTION_OPTIONS,
} from "../../adapter/activation/config.ts";
import { type ConfigSetting, setting, toggle } from "./config-items-shared.ts";

type CacheDiagnostics = CodexConversionConfig["openai"]["cacheDiagnostics"];

export function buildOpenAISettings(config: CodexConversionConfig, theme: Theme): ConfigSetting[] {
  return [
    ...buildModelBehaviorSettings(config),
    sectionHeader("transportHeader", "Transport", theme),
    ...buildTransportSettings(config),
    sectionHeader("compactionHeader", "Compaction", theme),
    ...buildCompactionSettings(config),
    sectionHeader("diagnosticsHeader", "Diagnostics", theme),
    ...buildDiagnosticsSettings(config),
  ];
}

function sectionHeader(id: string, title: string, theme: Theme): ConfigSetting {
  return setting({
    id,
    label: theme.fg("dim", title),
    currentValue: "",
  });
}

function buildModelBehaviorSettings(config: CodexConversionConfig): ConfigSetting[] {
  return [
    setting(
      {
        id: "midTurnSteering",
        label: "Mid-turn Steering",
        description:
          "Auto for GPT-6 models (Astra, Sol, Luna), GPT-6.1 Sol, GPT-6.2 Astra and Sol, and GPT-6.3 Astra over Responses WebSocket. Pi queued steering remains the fallback.",
        currentValue: config.openai.midTurnSteering ? "auto" : "off",
        values: ["auto", "off"],
      },
      (value, current) => ({
        ...current,
        openai: { ...current.openai, midTurnSteering: value === "auto" },
      }),
    ),
    setting(
      {
        id: "asyncCodeMode",
        label: "Async Code Mode",
        description:
          "Auto for direct exec on GPT-6 (Astra, Sol, Luna), GPT-6.1 Sol, GPT-6.2 Astra and Sol, and GPT-6.3 Astra Responses WebSocket. Pi preflight and Code Mode yield/wait are retained; hosted programmatic tools are excluded.",
        currentValue: config.openai.asyncCodeMode ? "auto" : "off",
        values: ["auto", "off"],
      },
      (value, current) => ({
        ...current,
        openai: { ...current.openai, asyncCodeMode: value === "auto" },
      }),
    ),
    toggle("fast", "Fast mode", config.openai.fast, (enabled, current) => ({
      ...current,
      openai: { ...current.openai, fast: enabled },
    })),
    toggle(
      "cacheKeepalive",
      "Cache keepalive",
      config.openai.cacheKeepalive,
      (enabled, current) => ({
        ...current,
        openai: { ...current.openai, cacheKeepalive: enabled },
      }),
    ),
    setting(
      {
        id: "verbosity",
        label: "Verbosity",
        currentValue: config.openai.verbosity,
        values: ["low", "medium", "high"],
      },
      (value, current) => ({
        ...current,
        openai: {
          ...current.openai,
          verbosity:
            normalizeCodexVerbosity(value) ?? DEFAULT_CODEX_CONVERSION_CONFIG.openai.verbosity,
        },
      }),
    ),
  ];
}

function buildTransportSettings(config: CodexConversionConfig): ConfigSetting[] {
  return [
    toggle(
      "responsesLite",
      "Proxy Responses Lite",
      config.openai.proxyResponsesLite,
      (enabled, current) => ({
        ...current,
        openai: { ...current.openai, proxyResponsesLite: enabled },
      }),
    ),
    toggle(
      "forceCachedWebSockets",
      "Cached WebSocket upgrade",
      config.openai.forceCachedWebSockets,
      (enabled, current) => ({
        ...current,
        openai: { ...current.openai, forceCachedWebSockets: enabled },
      }),
    ),
  ];
}

function retentionLabel(value: number): string {
  return `${value}k${value === 64 ? " (Codex native)" : ""}`;
}

function buildCompactionSettings(config: CodexConversionConfig): ConfigSetting[] {
  return [
    setting(
      {
        id: "responsesCompaction",
        label: "OpenAI compaction",
        description:
          "server-side uses OpenAI's remote compaction for Codex transport and configured Responses providers; choco-pi summarizes locally.",
        currentValue: config.compaction.responsesCompaction ? "server-side" : "choco-pi",
        values: ["server-side", "choco-pi"],
      },
      (value, current) => ({
        ...current,
        compaction: { ...current.compaction, responsesCompaction: value === "server-side" },
      }),
    ),
    setting(
      {
        id: "v2UserMessageRetention",
        label: "Preserved user messages",
        currentValue: retentionLabel(config.compaction.v2UserMessageRetention),
        values: V2_USER_MESSAGE_RETENTION_OPTIONS.map(retentionLabel),
      },
      (value, current) => ({
        ...current,
        compaction: {
          ...current.compaction,
          v2UserMessageRetention: normalizeV2UserMessageRetention(Number.parseInt(value, 10)) ?? 64,
        },
      }),
    ),
  ];
}

function cacheDiagnosticsWithLog(enabled: boolean, previous: CacheDiagnostics): CacheDiagnostics {
  if (enabled) return "status-and-log";
  return previous === "off" ? "off" : "status";
}

function buildDiagnosticsSettings(config: CodexConversionConfig): ConfigSetting[] {
  return [
    toggle(
      "cacheDiagnosticsStatus",
      "Cache status line",
      config.openai.cacheDiagnostics !== "off",
      (enabled, current) => ({
        ...current,
        openai: {
          ...current.openai,
          cacheDiagnostics: enabled ? "status" : "off",
        },
      }),
    ),
    toggle(
      "cacheDiagnosticsLog",
      "Cache log file",
      config.openai.cacheDiagnostics === "status-and-log",
      (enabled, current) => ({
        ...current,
        openai: {
          ...current.openai,
          cacheDiagnostics: cacheDiagnosticsWithLog(enabled, current.openai.cacheDiagnostics),
        },
      }),
    ),
  ];
}
