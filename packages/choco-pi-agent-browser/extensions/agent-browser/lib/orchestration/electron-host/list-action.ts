import { discoverElectronApps, type ElectronDiscoveryResult } from "../../electron/discovery.ts";
import type { CompiledAgentBrowserElectron } from "../../input-modes/types.ts";
import type { RuntimeValue } from "../../parsing.ts";
import { buildAgentBrowserResultCategoryDetails } from "../../results/categories.ts";
import { formatAsStringConversion } from "../../results/text.ts";
import { redactSensitiveText } from "../../runtime.ts";
import { redactToolDetails } from "../browser-run/final-result.ts";
import type { AgentBrowserToolResult } from "../browser-run/types.ts";
import {
  getDisplayedCompiledElectron,
  type ElectronHostAction,
  type ElectronHostInputOptions,
} from "./host-options.ts";
import {
  ELECTRON_EXISTING_AUTH_GUIDANCE,
  ELECTRON_PROFILE_ISOLATION_DETAILS,
  ELECTRON_PROFILE_ISOLATION_NOTE,
} from "./profile-isolation.ts";

const ELECTRON_LIST_VISIBLE_APP_LIMIT = 10;

type DiscoveredElectronApp = ElectronDiscoveryResult["apps"][number];

function isLikelySensitiveApp(app: DiscoveredElectronApp): boolean {
  return app.sensitivity?.level === "likely-sensitive";
}

function formatElectronListHeader(result: ElectronDiscoveryResult): string {
  return result.omittedCount > 0
    ? `Electron apps (${result.apps.length} shown, ${result.omittedCount} omitted):`
    : `Electron apps (${result.apps.length} found):`;
}

function formatElectronAppLine(app: DiscoveredElectronApp): string {
  const identifier = app.bundleId ?? app.desktopId;
  const path = app.appPath ?? app.executablePath;
  const sensitivity = app.sensitivity
    ? ` [likely sensitive: ${app.sensitivity.categories.join(", ")}]`
    : "";
  return `- ${app.name}${identifier ? ` (${identifier})` : ""}${sensitivity} — ${path}`;
}

function formatNoElectronAppsLine(result: ElectronDiscoveryResult): string {
  return result.query
    ? `No Electron apps matched query "${result.query}".`
    : "No Electron apps found in the supported scan locations.";
}

function formatElectronListOmissionLines(result: ElectronDiscoveryResult): string[] {
  const visibleOmittedCount = Math.max(0, result.apps.length - ELECTRON_LIST_VISIBLE_APP_LIMIT);
  const lines: string[] = [];
  if (visibleOmittedCount > 0)
    lines.push(
      `${visibleOmittedCount} additional app(s) omitted from visible output; see details.electron.apps.`,
    );
  if (result.omittedCount > 0)
    lines.push(`${result.omittedCount} app(s) omitted by max_results=${result.maxResults}.`);
  return lines;
}

function formatSensitiveAppGuidanceLines(result: ElectronDiscoveryResult): string[] {
  if (!result.apps.some(isLikelySensitiveApp)) return [];
  return [
    "Review likely-sensitive apps and use caller-owned allow/deny policy before launch.",
    ELECTRON_PROFILE_ISOLATION_NOTE,
    ELECTRON_EXISTING_AUTH_GUIDANCE,
  ];
}

function formatElectronListVisibleText(result: ElectronDiscoveryResult): string {
  const visibleApps = result.apps.slice(0, ELECTRON_LIST_VISIBLE_APP_LIMIT);
  const appLines =
    visibleApps.length === 0
      ? [formatNoElectronAppsLine(result)]
      : visibleApps.map(formatElectronAppLine);
  return [
    formatElectronListHeader(result),
    ...appLines,
    ...formatElectronListOmissionLines(result),
    ...formatSensitiveAppGuidanceLines(result),
  ].join("\n");
}

function buildElectronListSuccessResult(
  compiledElectron: CompiledAgentBrowserElectron,
  discovery: ElectronDiscoveryResult,
): AgentBrowserToolResult {
  const text = redactSensitiveText(formatElectronListVisibleText(discovery));
  const sensitiveAppCount = discovery.apps.filter(isLikelySensitiveApp).length;
  const args: string[] = [];
  const details = {
    args,
    compiledElectron,
    electron: {
      action: "list" as const,
      apps: discovery.apps,
      maxResults: discovery.maxResults,
      omittedCount: discovery.omittedCount || undefined,
      platform: discovery.platform,
      profileIsolation: ELECTRON_PROFILE_ISOLATION_DETAILS,
      query: discovery.query,
      sensitiveAppCount: sensitiveAppCount || undefined,
      skippedCount: discovery.skippedCount,
      status: "succeeded" as const,
    },
    ...buildAgentBrowserResultCategoryDetails({ args: [], succeeded: true }),
    summary:
      discovery.omittedCount > 0
        ? `Electron app discovery found ${discovery.apps.length} app(s) and omitted ${discovery.omittedCount}.`
        : `Electron app discovery found ${discovery.apps.length} app(s).`,
  };
  return {
    content: [{ type: "text", text }],
    details: redactToolDetails(details, []),
    isError: false,
  };
}

function buildElectronListFailureResult(
  compiledElectron: CompiledAgentBrowserElectron | undefined,
  cause: RuntimeValue,
): AgentBrowserToolResult {
  const errorText = cause instanceof Error ? cause.message : formatAsStringConversion(cause);
  const text = redactSensitiveText(`Electron app discovery failed: ${errorText}`);
  const args: string[] = [];
  const details = {
    args,
    compiledElectron,
    electron: {
      action: "list" as const,
      error: errorText,
      status: "failed" as const,
    },
    ...buildAgentBrowserResultCategoryDetails({ args: [], errorText, succeeded: false }),
    summary: "Electron app discovery failed.",
  };
  return {
    content: [{ type: "text", text }],
    details: redactToolDetails(details, []),
    isError: true,
  };
}

export async function runElectronListAction(
  options: ElectronHostInputOptions,
  compiledElectron: ElectronHostAction<"list">,
): Promise<AgentBrowserToolResult> {
  const displayedElectron = getDisplayedCompiledElectron(options, compiledElectron);
  try {
    const discovery = await discoverElectronApps({
      maxResults: compiledElectron.maxResults,
      query: compiledElectron.query,
    });
    return buildElectronListSuccessResult(displayedElectron, discovery);
  } catch (error) {
    const cause = error instanceof Error ? error : String(error);
    return buildElectronListFailureResult(displayedElectron, cause);
  }
}
