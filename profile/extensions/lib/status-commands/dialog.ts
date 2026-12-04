import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { formatUsageReport, readProviderUsages, resetCodexUsage } from "../../provider-usage.ts";
import { summarizeMcpServers } from "../../session-status.ts";
import { runAgentPreferencesOutcome } from "../agent-preferences-dialog.ts";
import { AGENT_OUTCOME_PREFIX, getPreferencesProvider } from "../agent-preferences.ts";
import { CODEX_OUTCOME_PREFIX, codexOutcomeRunner } from "../codex-preferences.ts";
import { CodexResetError } from "../codex-resets.ts";
import { buildContextReport } from "../context-report.ts";
import { rethrowUnlessStaleContext } from "../lifecycle.ts";
import {
  layoutStats,
  loadStatsSnapshot,
  peekStatsSnapshot,
  registryModelNames,
  registryPriceLookup,
  statsBody,
  type StatsSnapshot,
} from "../stats/report.ts";
import { usageReportFrame } from "../usage-report.ts";
import {
  getToolInventory,
  registerDialogClose,
  registeredMcpNames,
  rememberPromptOptions,
  statsRoots,
} from "./host-state.ts";
import { preferencesSummary, type PreferencesFocus } from "./preferences.ts";
import {
  buildStatusReport,
  contextBody,
  reportThenNotify,
  statsDataKey,
  statsViewOf,
  statusBody,
} from "./reports.ts";
import { PREFERENCES_UNAVAILABLE, StatusDialog } from "./status-dialog.ts";
import type { StatusTabId, TabLoad } from "./tabs.ts";

async function showNonTuiTab(
  ctx: ExtensionCommandContext,
  thinkingLevel: string,
  initial: StatusTabId,
  initialExpanded: boolean,
): Promise<undefined> {
  if (initial === "preferences") {
    preferencesSummary(ctx);
    return undefined;
  }
  if (initial === "status") {
    const cwd = ctx.cwd;
    const names = registeredMcpNames();
    const owner = ctx.sessionManager;
    const currentSessionId = owner.getSessionId.bind(owner);
    const sessionId = currentSessionId();
    const label = await summarizeMcpServers(cwd, names);
    if (currentSessionId() !== sessionId) return undefined;
    rememberPromptOptions(ctx, sessionId);
    const body = statusBody(ctx, thinkingLevel, undefined, initialExpanded, label);
    reportThenNotify(ctx, () => buildStatusReport(ctx, thinkingLevel, label), body);
    return undefined;
  }
  if (initial === "stats") {
    const owner = ctx.sessionManager;
    const currentSessionId = owner.getSessionId.bind(owner);
    const sessionId = currentSessionId();
    const view = statsViewOf("");
    const body = await statsBody({
      cwd: ctx.cwd,
      roots: statsRoots(),
      view: { period: view.period, scope: view.scope, expanded: initialExpanded },
      priceLookup: registryPriceLookup(ctx.modelRegistry),
      modelNames: registryModelNames(ctx.modelRegistry),
    });
    if (currentSessionId() !== sessionId) return undefined;
    ctx.ui.notify(body, "info");
    return undefined;
  }
  if (initial === "context") {
    rememberPromptOptions(ctx, ctx.sessionManager.getSessionId());
    const inventory = getToolInventory();
    const body = contextBody(ctx, initialExpanded, false);
    reportThenNotify(
      ctx,
      inventory
        ? () => buildContextReport(inventory, ctx, ctx.getSystemPromptOptions())
        : undefined,
      body,
    );
    return undefined;
  }
  const owner = ctx.sessionManager;
  const currentSessionId = owner.getSessionId.bind(owner);
  const sessionId = currentSessionId();
  const report = await readProviderUsages(ctx);
  if (currentSessionId() !== sessionId) return undefined;
  reportThenNotify(ctx, () => usageReportFrame(sessionId, report), formatUsageReport(report));
  return undefined;
}

function createStatsLoader(
  ctx: ExtensionCommandContext,
): (tabExpanded: boolean, variant: string) => TabLoad {
  let statsShown: { key: string; snapshot: StatsSnapshot } | undefined;
  let statsRequest = 0;
  return (tabExpanded: boolean, variant: string): TabLoad => {
    const request = ++statsRequest;
    const view = statsViewOf(variant);
    const key = statsDataKey(view);
    const layout = {
      expanded: tabExpanded,
      section: view.section,
      style: ctx.ui.theme,
      modelNames: registryModelNames(ctx.modelRegistry),
    };
    if (statsShown?.key === key) return layoutStats(statsShown.snapshot, layout);
    const options = {
      cwd: ctx.cwd,
      roots: statsRoots(),
      period: view.period,
      scope: view.scope,
      priceLookup: registryPriceLookup(ctx.modelRegistry),
    };
    const ready = peekStatsSnapshot(options);
    if (ready !== undefined) {
      statsShown = { key, snapshot: ready };
      return layoutStats(ready, layout);
    }
    return loadStatsSnapshot(options).then((snapshot) => {
      if (request === statsRequest) statsShown = { key, snapshot };
      return layoutStats(snapshot, layout);
    });
  };
}

async function showTabOnce(
  ctx: ExtensionCommandContext,
  thinkingLevel: string,
  initial: StatusTabId,
  initialFocus: PreferencesFocus,
  initialExpanded: boolean,
): Promise<string | undefined> {
  if (ctx.mode !== "tui") {
    return showNonTuiTab(ctx, thinkingLevel, initial, initialExpanded);
  }
  const provider = getPreferencesProvider();
  if (initial === "preferences" && !provider) {
    ctx.ui.notify(PREFERENCES_UNAVAILABLE, "warning");
    return undefined;
  }
  return ctx.ui.custom<string | undefined>((tui, theme, _keybindings, done) =>
    new StatusDialog({
      ctx,
      thinkingLevel,
      provider,
      initial,
      initialFocus,
      initialExpanded,
      loadStats: createStatsLoader(ctx),
      tui,
      theme,
      done,
    }).component(),
  );
}

async function runCodexReset(
  ctx: ExtensionCommandContext,
  isCurrent: () => boolean,
): Promise<boolean> {
  try {
    const message = await resetCodexUsage(ctx, isCurrent);
    if (!isCurrent()) return false;
    if (message) ctx.ui.notify(message, "info");
  } catch (error) {
    if (!isCurrent()) return false;
    if (!(error instanceof CodexResetError)) {
      rethrowUnlessStaleContext(error);
      return false;
    }
    ctx.ui.notify(error.message, "error");
  }
  return true;
}

async function runPreferencesOutcome(
  outcome: string,
  ctx: ExtensionCommandContext,
  isCurrent: () => boolean,
): Promise<PreferencesFocus | undefined> {
  if (outcome.startsWith(AGENT_OUTCOME_PREFIX)) {
    const focus = await runAgentPreferencesOutcome(outcome, ctx);
    return isCurrent() ? focus : undefined;
  }
  if (outcome.startsWith(CODEX_OUTCOME_PREFIX)) {
    const runCodexOutcome = codexOutcomeRunner();
    if (!runCodexOutcome) return undefined;
    const handled = await runCodexOutcome(outcome, ctx);
    return isCurrent() ? handled : undefined;
  }
  const provider = getPreferencesProvider();
  if (!provider) return undefined;
  const handled = await provider.runOutcome(outcome, ctx);
  return isCurrent() ? handled : undefined;
}

type NextDialog = { tab: StatusTabId; focus: PreferencesFocus };

async function nextDialogAfter(
  outcome: string,
  ctx: ExtensionCommandContext,
  isCurrent: () => boolean,
): Promise<NextDialog | undefined> {
  if (outcome === "usage:reset-codex") {
    return (await runCodexReset(ctx, isCurrent)) ? { tab: "usage", focus: {} } : undefined;
  }
  const focus = await runPreferencesOutcome(outcome, ctx, isCurrent);
  return focus === undefined ? undefined : { tab: "preferences", focus };
}

export async function showTab(
  ctx: ExtensionCommandContext,
  thinkingLevel: string,
  initial: StatusTabId,
  initialFocus: PreferencesFocus = {},
  initialExpanded = false,
): Promise<void> {
  let next: NextDialog = { tab: initial, focus: initialFocus };
  let current = true;
  const isCurrent = (): boolean => current;
  const unregister = registerDialogClose(() => {
    current = false;
  });
  try {
    for (;;) {
      const outcome = await showTabOnce(ctx, thinkingLevel, next.tab, next.focus, initialExpanded);
      if (!current || outcome === undefined) return;
      const following = await nextDialogAfter(outcome, ctx, isCurrent);
      if (following === undefined) return;
      next = following;
    }
  } finally {
    unregister();
  }
}
