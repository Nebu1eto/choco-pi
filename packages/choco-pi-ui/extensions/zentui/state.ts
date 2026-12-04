import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ModelLabelSource } from "./config.ts";
import {
  buildCacheReadLabel,
  buildCacheWriteLabel,
  buildContextLabel,
  buildCostLabel,
  buildTokenLabel,
  formatProviderLabel,
  readUsageEntries,
  type SessionEntry,
  usageTotalsForEntries,
} from "./format.ts";
import type { GitStatusSummary } from "./git.ts";
import type { PackageVersionResult } from "./package-version.ts";
import type { RuntimeInfo } from "./runtime.ts";
import type { FooterTelemetry } from "./telemetry.ts";

export type FooterState = GitStatusSummary & {
  modelLabel: string;
  modelId: string;
  modelName: string;
  providerLabel: string;
  contextLabel: string;
  tokenLabel: string;
  cacheReadLabel: string;
  cacheWriteLabel: string;
  costLabel: string;
  subscription: boolean;
  autoCompaction: boolean;
  runtime?: RuntimeInfo;
  packageVersion?: PackageVersionResult;
  sessionStartEpoch?: number;
};

type UsageLabelSnapshot = {
  count: number;
  lastEntry: SessionEntry | undefined;
  cacheHitIcon: string;
};

const usageLabelSnapshots = new WeakMap<FooterState, UsageLabelSnapshot>();

export function createInitialState(gitDefaults: GitStatusSummary): FooterState {
  return {
    modelLabel: "no-model",
    modelId: "",
    modelName: "",
    providerLabel: "Unknown",
    contextLabel: "--",
    tokenLabel: "↑0 ↓0",
    cacheReadLabel: "",
    cacheWriteLabel: "",
    costLabel: "$0.000",
    subscription: false,
    autoCompaction: false,
    runtime: undefined,
    packageVersion: undefined,
    sessionStartEpoch: Date.now(),
    ...gitDefaults,
  };
}

export function modelLabelFor(
  state: Pick<FooterState, "modelId" | "modelName">,
  source: ModelLabelSource,
): string {
  return source === "name"
    ? state.modelName || state.modelId || "no-model"
    : state.modelId || "no-model";
}

function applyUsageLabels(
  state: FooterState,
  entries: readonly SessionEntry[],
  cacheHitIcon: string,
): void {
  const totals = usageTotalsForEntries(entries);
  state.tokenLabel = buildTokenLabel(totals, cacheHitIcon);
  state.cacheReadLabel = buildCacheReadLabel(totals.cacheRead);
  state.cacheWriteLabel = buildCacheWriteLabel(totals.cacheWrite);
  state.costLabel = buildCostLabel(totals);
  usageLabelSnapshots.set(state, {
    count: entries.length,
    lastEntry: entries.at(-1),
    cacheHitIcon,
  });
}

export function refreshUsageLabels(
  state: FooterState,
  ctx: ExtensionContext,
  cacheHitIcon: string,
): void {
  const entries = readUsageEntries(ctx);
  if (!entries) return;
  const snapshot = usageLabelSnapshots.get(state);
  if (
    snapshot?.count === entries.length &&
    snapshot.lastEntry === entries.at(-1) &&
    snapshot.cacheHitIcon === cacheHitIcon
  ) {
    return;
  }
  applyUsageLabels(state, entries, cacheHitIcon);
}

export function syncState(
  state: FooterState,
  ctx: ExtensionContext,
  cacheHitIcon: string,
  telemetry: FooterTelemetry = {},
): void {
  const m = ctx.model;
  state.modelId = m?.id ?? "";
  state.modelName = m?.name ?? "";
  state.modelLabel = modelLabelFor(state, "id");
  state.providerLabel = formatProviderLabel(ctx.model?.provider);
  state.contextLabel = buildContextLabel(ctx);
  applyUsageLabels(state, readUsageEntries(ctx) ?? [], cacheHitIcon);
  state.subscription = telemetry.subscription === true;
  state.autoCompaction = telemetry.autoCompaction === true;
}
