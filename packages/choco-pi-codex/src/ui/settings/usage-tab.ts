import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import { errorMessage } from "@choco-pi/shared/value-guards";
import {
  consumeCodexRateLimitResetCredit,
  createCodexRateLimitResetRedeemRequestId,
  fetchCodexUsage,
} from "../../codex-usage/client.ts";
import {
  isCodexUsageUnavailable,
  type CodexRateLimitResetConsumeResult,
  type CodexRateLimitResetCredit,
  type CodexUsageResult,
  type CodexUsageSnapshot,
} from "../../codex-usage/payload.ts";

type UsageState = CodexUsageResult | { error: string };

export interface UsageTabOptions {
  initialUsage?: UsageState | undefined;
  onRefreshUsage?: (() => Promise<CodexUsageResult>) | undefined;
  onConsumeResetCredit?:
    | ((redeemRequestId: string) => Promise<CodexRateLimitResetConsumeResult>)
    | undefined;
}

export interface UsageTabController {
  ensureLoaded(): void;
  handleInput(data: string): boolean;
  render(theme: Theme): string[];
}

type ResetMessage = { kind: "info" | "error"; text: string };

interface UsageTabSession {
  readonly ctx: ExtensionContext;
  readonly options: UsageTabOptions;
  readonly requestRender: () => void;
  usageState: UsageState | undefined;
  usageLoading: boolean;
  resetLoading: boolean;
  resetLockedUntilRefresh: boolean;
  resetRedeemRequestId: string | undefined;
  resetMessage: ResetMessage | undefined;
}

export function createUsageTab(
  ctx: ExtensionContext,
  options: UsageTabOptions,
  requestRender: () => void,
): UsageTabController {
  const session: UsageTabSession = {
    ctx,
    options,
    requestRender,
    usageState: options.initialUsage,
    usageLoading: false,
    resetLoading: false,
    resetLockedUntilRefresh: false,
    resetRedeemRequestId: undefined,
    resetMessage: undefined,
  };

  return {
    ensureLoaded() {
      if (!session.usageState) loadUsage(session);
    },
    handleInput(data) {
      if (data.toLowerCase() === "r") {
        if (!session.resetLoading) loadUsage(session, true);
        return true;
      }
      if (matchesKey(data, "ctrl+r")) {
        consumeReset(session);
        return true;
      }
      return false;
    },
    render(theme) {
      return formatUsageLines(
        theme,
        session.usageState,
        session.usageLoading,
        session.resetLoading,
        session.resetLockedUntilRefresh,
        session.resetMessage,
      );
    },
  };
}

function loadUsage(session: UsageTabSession, unlockReset = false): void {
  if (session.usageLoading) return;
  session.usageLoading = true;
  session.requestRender();
  (session.options.onRefreshUsage ?? (() => fetchCodexUsage(session.ctx)))()
    .then((usage) => {
      session.usageState = usage;
      if (unlockReset) {
        session.resetLockedUntilRefresh = false;
        session.resetRedeemRequestId = undefined;
        session.resetMessage = undefined;
      }
    })
    .catch((cause: unknown) => {
      session.usageState = { error: errorMessage(cause) };
    })
    .finally(() => {
      session.usageLoading = false;
      session.requestRender();
    });
}

function consumeReset(session: UsageTabSession): void {
  if (session.resetLoading || session.usageLoading) return;
  if (session.resetLockedUntilRefresh) {
    session.resetMessage = { kind: "info", text: "Press R to refresh before using another reset." };
    session.requestRender();
    return;
  }
  if (!canConsumeResetCredit(session.usageState)) return;
  session.resetLoading = true;
  session.resetMessage = undefined;
  session.resetRedeemRequestId ??= createCodexRateLimitResetRedeemRequestId();
  const redeemRequestId = session.resetRedeemRequestId;
  session.requestRender();
  redeemResetCredit(session, redeemRequestId)
    .then((result) => {
      session.resetMessage = resetResultMessage(result);
      session.resetLockedUntilRefresh = true;
      session.resetRedeemRequestId = undefined;
      session.usageState = undefined;
      loadUsage(session);
    })
    .catch((cause: unknown) => {
      session.resetMessage = {
        kind: "error",
        text: `${errorMessage(cause)} Press Ctrl+R to retry the same reset request, or R to refresh.`,
      };
    })
    .finally(() => {
      session.resetLoading = false;
      session.requestRender();
    });
}

function redeemResetCredit(
  session: UsageTabSession,
  redeemRequestId: string,
): Promise<CodexRateLimitResetConsumeResult> {
  const consume =
    session.options.onConsumeResetCredit ??
    ((id: string) => consumeCodexRateLimitResetCredit(session.ctx, id));
  return consume(redeemRequestId);
}

function resetResultMessage(result: CodexRateLimitResetConsumeResult): ResetMessage {
  const succeeded = result.outcome === "reset" || result.outcome === "already_redeemed";
  return { kind: succeeded ? "info" : "error", text: formatResetConsumeResult(result) };
}

function formatUsageLines(
  theme: Theme,
  usageState: UsageState | undefined,
  loading: boolean,
  resetLoading: boolean,
  resetLockedUntilRefresh: boolean,
  resetMessage: { kind: "info" | "error"; text: string } | undefined,
): string[] {
  if (!usageState) return [theme.fg("dim", "  Loading Codex usage…")];
  if ("error" in usageState)
    return [theme.fg("error", `  ${usageState.error}`), theme.fg("dim", "  Press R to retry.")];
  if (isCodexUsageUnavailable(usageState))
    return [
      `  ${theme.bold("Codex usage unavailable")}${loading ? theme.fg("dim", "  refreshing…") : ""}`,
      theme.fg("warning", `  ${usageState.reason}`),
    ];

  const rows = usageState.limits.map((limit) => {
    const primary = usageColumns(limit.primary);
    const secondary = usageColumns(limit.secondary);
    return [
      limit.limitName ?? limit.limitId,
      primary.bar,
      primary.percent,
      primary.reset,
      secondary.bar,
      secondary.percent,
      secondary.reset,
    ];
  });
  const headers = ["Limit", "5h left", "", "Reset", "Weekly left", "", "Reset"];
  const widths = columnWidths([headers, ...rows]);
  return [
    `  ${theme.bold(`Codex usage${usageState.planType ? ` · ${usageState.planType}` : ""}`)}${loading ? theme.fg("dim", "  refreshing…") : ""}`,
    ...formatResetCreditLines(
      theme,
      usageState,
      resetLoading,
      resetLockedUntilRefresh,
      resetMessage,
    ),
    "",
    formatUsageRow(
      headers.map((header) => theme.fg("dim", header)),
      widths,
    ),
    theme.fg(
      "borderMuted",
      `  ${"─".repeat(widths.reduce((sum, width) => sum + width, 0) + 2 * (widths.length - 1))}`,
    ),
    ...rows.map((row) => formatUsageRow(row, widths)),
  ];
}

function canConsumeResetCredit(usageState: UsageState | undefined): boolean {
  return Boolean(
    usageState &&
    !("error" in usageState) &&
    !isCodexUsageUnavailable(usageState) &&
    (usageState.resetCredits?.availableCount ?? 0) > 0,
  );
}

function formatResetCreditLines(
  theme: Theme,
  usageState: CodexUsageSnapshot,
  resetLoading: boolean,
  resetLockedUntilRefresh: boolean,
  resetMessage: { kind: "info" | "error"; text: string } | undefined,
): string[] {
  const count = usageState.resetCredits?.availableCount;
  const hint =
    count && count > 0
      ? theme.fg(
          "dim",
          resetLockedUntilRefresh ? "  R to refresh before another reset" : "  Ctrl+R to use one",
        )
      : "";
  const lines = [
    `  Banked resets: ${theme.bold(count === undefined ? "unknown" : String(count))}${hint}${resetLoading ? theme.fg("dim", "  resetting…") : ""}`,
  ];
  if (count && count > 0)
    lines.push(
      theme.fg(
        "dim",
        `  Expires: ${formatResetCreditExpiries(usageState.resetCredits?.credits ?? [])}`,
      ),
    );
  if (resetMessage)
    lines.push(
      resetMessage.kind === "error"
        ? theme.fg("error", `  ${resetMessage.text}`)
        : theme.fg("accent", `  ${resetMessage.text}`),
    );
  return lines;
}

function formatResetCreditExpiries(credits: CodexRateLimitResetCredit[]): string {
  const expiringCredits = credits
    .map((credit) => ({
      credit,
      expiresAtMs: credit.expiresAt ? Date.parse(credit.expiresAt) : Number.NaN,
    }))
    .filter(
      (item) =>
        Number.isFinite(item.expiresAtMs) &&
        (!item.credit.status || item.credit.status === "available"),
    )
    .sort((left, right) => left.expiresAtMs - right.expiresAtMs);
  if (expiringCredits.length === 0) return "unknown";
  const shown = expiringCredits
    .slice(0, 3)
    .map((item, index) => `#${index + 1} ${formatResetCreditExpiry(item.expiresAtMs)}`);
  const hiddenCount = expiringCredits.length - shown.length;
  return `${shown.join(" · ")}${hiddenCount > 0 ? ` · +${hiddenCount} more` : ""}`;
}

function formatResetCreditExpiry(expiresAtMs: number): string {
  const minutes = Math.round((expiresAtMs - Date.now()) / 60000);
  if (minutes <= 0) return "expired";
  if (minutes < 90) return `in ~${minutes}m`;
  if (minutes < 60 * 48) return `in ~${Math.round(minutes / 60)}h`;
  return `in ~${Math.round(minutes / 1440)}d`;
}

function formatResetConsumeResult(result: CodexRateLimitResetConsumeResult): string {
  if (result.outcome === "reset") return "Codex rate limits reset.";
  if (result.outcome === "already_redeemed") return "Reset already applied; refreshed usage.";
  if (result.outcome === "nothing_to_reset") return "No active Codex limit to reset.";
  if (result.outcome === "no_credit") return "No banked resets available.";
  return "Reset response was not recognized; refreshed usage.";
}

function columnWidths(rows: string[][]): number[] {
  const columnCount = Math.max(...rows.map((row) => row.length));
  return Array.from({ length: columnCount }, (_, index) =>
    Math.max(...rows.map((row) => stripAnsi(row[index] ?? "").length)),
  );
}

const ANSI_COLOR_SEQUENCE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

function stripAnsi(value: string): string {
  return value.replace(ANSI_COLOR_SEQUENCE, "");
}
function padCell(value: string, width: number): string {
  return value + " ".repeat(Math.max(0, width - stripAnsi(value).length));
}
function formatUsageRow(row: string[], widths: number[]): string {
  return `  ${row.map((cell, index) => padCell(cell, widths[index] ?? 0)).join("  ")}`;
}

interface UsageColumns {
  bar: string;
  percent: string;
  reset: string;
}

function usageColumns(
  window:
    | {
        usedPercent?: number | undefined;
        windowMinutes?: number | undefined;
        resetsAt?: number | undefined;
      }
    | undefined,
): UsageColumns {
  if (!window) return { bar: "", percent: "", reset: "" } satisfies UsageColumns;
  const percent =
    window.usedPercent === undefined
      ? undefined
      : 100 - Math.max(0, Math.min(100, window.usedPercent));
  return {
    bar: usageBar(percent),
    percent: percent === undefined ? "?%" : `${Math.round(percent)}%`,
    reset: formatResetShort(window.resetsAt),
  } satisfies UsageColumns;
}

function usageBar(percent: number | undefined): string {
  if (percent === undefined) return "░░░░░░░░░░";
  const filled = Math.max(0, Math.min(10, Math.round(percent / 10)));
  return "█".repeat(filled) + "░".repeat(10 - filled);
}

function formatResetShort(timestampSeconds: number | undefined): string {
  if (!timestampSeconds) return "reset ?";
  const minutes = Math.max(0, Math.round((timestampSeconds * 1000 - Date.now()) / 60000));
  if (minutes < 90) return `~${minutes}m`;
  if (minutes < 60 * 48) return `~${Math.round(minutes / 60)}h`;
  return `~${Math.round(minutes / 1440)}d`;
}
