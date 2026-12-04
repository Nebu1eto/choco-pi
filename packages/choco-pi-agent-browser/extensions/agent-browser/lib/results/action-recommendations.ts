import { isOpenNavigationCommand, isPageMutationCommand } from "../command-taxonomy.ts";
import { isPendingRecordingArtifact } from "./artifact-manifest.ts";
import type {
  AgentBrowserFailureCategory,
  AgentBrowserResultCategory,
  AgentBrowserSuccessCategory,
  FileArtifactMetadata,
} from "./contracts.ts";
import {
  applySessionToNextActions,
  buildNextToolAction,
  type AgentBrowserNextAction,
} from "./next-actions.ts";
import {
  AGENT_BROWSER_RECOVERY_NEXT_ACTION_IDS,
  buildRecoveryNextActions,
  type AgentBrowserRecoveryContext,
} from "./recovery-actions.ts";

function buildArtifactAction(path: string): AgentBrowserNextAction {
  return {
    artifactPath: path,
    id: "use-saved-artifact",
    reason:
      "Use the saved artifact path from the structured result instead of scraping it from text.",
    safety: "Verify artifact metadata such as exists/status before treating the file as durable.",
    tool: "agent_browser",
  };
}

function buildArtifactVerificationAction(artifact: FileArtifactMetadata): AgentBrowserNextAction {
  return {
    artifactPath: artifact.path,
    id: "verify-artifact-path",
    reason: "The wrapper has artifact metadata but did not verify this file as present on disk.",
    safety:
      "Check details.artifactVerification and the filesystem before treating the artifact as durable.",
    tool: "agent_browser",
  };
}

function buildElectronToolAction(options: {
  action: "cleanup" | "probe" | "status";
  id: string;
  launchId: string;
  reason: string;
  safety?: string;
}): AgentBrowserNextAction {
  if (options.safety) {
    return {
      id: options.id,
      params: { electron: { action: options.action, launch_id: options.launchId } },
      reason: options.reason,
      safety: options.safety,
      tool: "agent_browser",
    };
  }
  return {
    id: options.id,
    params: { electron: { action: options.action, launch_id: options.launchId } },
    reason: options.reason,
    tool: "agent_browser",
  };
}

function getDownloadRetryPath(
  args: string[] | undefined,
  fallback: string | undefined,
): string | undefined {
  if (fallback) return fallback;
  if (!args || args.length === 0) return undefined;
  const downloadFlagIndex = args.indexOf("--download");
  if (downloadFlagIndex >= 0) {
    const candidate = args[downloadFlagIndex + 1];
    return candidate && !candidate.startsWith("-") ? candidate : undefined;
  }
  const downloadCommandIndex = args.indexOf("download");
  if (downloadCommandIndex >= 0 && args.length > downloadCommandIndex + 2) {
    return args[args.length - 1];
  }
  return undefined;
}

export interface AgentBrowserNextActionsOptions {
  artifacts?: FileArtifactMetadata[];
  args?: string[];
  command?: string;
  confirmationId?: string;
  electron?: {
    launchId?: string;
    sessionName?: string;
    status?: "active" | "cleaned" | "dead" | "failed" | "partial" | "succeeded";
  };
  failureCategory?: AgentBrowserFailureCategory;
  resultCategory: AgentBrowserResultCategory;
  recovery?: AgentBrowserRecoveryContext;
  savedFilePath?: string;
  sessionName?: string;
  successCategory?: AgentBrowserSuccessCategory;
}

type NextActionsBuilder = (options: AgentBrowserNextActionsOptions) => AgentBrowserNextAction[];

const DOWNLOAD_WAIT_SAFETY =
  "Use an explicit wait timeout; if you set top-level timeout_ms, keep it above the wait duration plus a small grace window.";

function buildDownloadWaitAction(path: string, reason: string): AgentBrowserNextAction {
  return buildNextToolAction({
    args: ["wait", "--download", path],
    id: "wait-for-download",
    reason,
    safety: DOWNLOAD_WAIT_SAFETY,
  });
}

function buildActiveElectronActions(
  launchId: string,
  sessionName: string | undefined,
): AgentBrowserNextAction[] {
  const actions = [
    buildElectronToolAction({
      action: "status",
      id: "status-electron-launch",
      launchId,
      reason:
        "Check the wrapper-tracked Electron launch liveness and current CDP targets without mutating the app.",
    }),
    buildElectronToolAction({
      action: "probe",
      id: "probe-electron-launch",
      launchId,
      reason:
        "Probe the attached Electron managed session and carry the wrapper launch_id for follow-up diagnostics.",
    }),
    buildElectronToolAction({
      action: "cleanup",
      id: "cleanup-electron-launch",
      launchId,
      reason:
        "Clean the wrapper-owned Electron process and isolated userDataDir when the run is complete.",
      safety:
        "Only operates on the launch_id created by electron.launch; explicit artifacts and manually launched apps remain host-owned.",
    }),
  ];
  if (!sessionName) return actions;
  return [
    ...actions,
    buildNextToolAction({
      args: ["--session", sessionName, "tab", "list"],
      id: "list-electron-tabs",
      reason: "Inspect attached Electron page/webview targets before choosing the active tab.",
    }),
    buildNextToolAction({
      args: ["--session", sessionName, "snapshot", "-i"],
      id: "snapshot-electron-session",
      reason: "Refresh interactive refs for the attached Electron session.",
      safety: "Use current Electron refs only after a fresh snapshot for this session.",
    }),
  ];
}

function buildElectronCleanupRetryActions(launchId: string): AgentBrowserNextAction[] {
  return [
    buildElectronToolAction({
      action: "status",
      id: "status-electron-launch",
      launchId,
      reason: "Inspect which wrapper-tracked Electron resources remain after partial cleanup.",
    }),
    buildElectronToolAction({
      action: "cleanup",
      id: "retry-electron-cleanup",
      launchId,
      reason:
        "Retry cleanup for the same wrapper-owned Electron launch after reviewing remaining resources.",
      safety:
        "Only retry for the same launch_id; do not use cleanup for manually launched Electron apps.",
    }),
  ];
}

function buildElectronNextActions(
  options: AgentBrowserNextActionsOptions,
): AgentBrowserNextAction[] {
  if (!options.electron?.launchId) return [];
  const { launchId, sessionName, status } = options.electron;
  if (options.resultCategory === "success" && status !== "cleaned") {
    return buildActiveElectronActions(launchId, sessionName);
  }
  if (options.resultCategory === "failure" && options.failureCategory === "cleanup-failed") {
    return buildElectronCleanupRetryActions(launchId);
  }
  return [];
}

function buildPageInspectionActions(command: string | undefined): AgentBrowserNextAction[] {
  if (isOpenNavigationCommand(command)) {
    return [
      buildNextToolAction({
        args: ["snapshot", "-i"],
        id: "inspect-opened-page",
        reason: "Inspect the opened page before choosing interactive refs.",
      }),
    ];
  }
  if (!isPageMutationCommand(command)) return [];
  return [
    buildNextToolAction({
      args: ["snapshot", "-i"],
      id: "inspect-after-mutation",
      reason: "Refresh interactive refs after a browser mutation, navigation, scroll, or rerender.",
      safety: "Do not reuse prior @refs until a fresh snapshot confirms they still exist.",
    }),
  ];
}

function buildUnverifiedArtifactAction(artifact: FileArtifactMetadata): AgentBrowserNextAction {
  if (artifact.kind !== "download") return buildArtifactVerificationAction(artifact);
  return buildDownloadWaitAction(
    artifact.path,
    "Upstream reported a download path, but the wrapper did not verify the file on disk.",
  );
}

function buildSavedArtifactActions(
  options: AgentBrowserNextActionsOptions,
): AgentBrowserNextAction[] {
  const actions: AgentBrowserNextAction[] = [];
  const artifacts = options.artifacts ?? [];
  const savedFileArtifact = options.savedFilePath
    ? artifacts.find((artifact) => artifact.path === options.savedFilePath)
    : undefined;
  if (options.savedFilePath && savedFileArtifact?.exists !== false) {
    actions.push(buildArtifactAction(options.savedFilePath));
  }
  for (const artifact of artifacts) {
    if (isPendingRecordingArtifact(artifact)) continue;
    if (artifact.exists === false) {
      actions.push(buildUnverifiedArtifactAction(artifact));
    } else if (artifact.path !== options.savedFilePath) {
      actions.push(buildArtifactAction(artifact.path));
    }
  }
  return actions;
}

function buildSuccessNextActions(
  options: AgentBrowserNextActionsOptions,
): AgentBrowserNextAction[] {
  return [...buildPageInspectionActions(options.command), ...buildSavedArtifactActions(options)];
}

function buildMissingArtifactActions(
  options: AgentBrowserNextActionsOptions,
): AgentBrowserNextAction[] {
  return (options.artifacts ?? []).flatMap((artifact) => {
    if (
      isPendingRecordingArtifact(artifact) ||
      (artifact.exists !== false && artifact.status !== "stale")
    )
      return [];
    if (artifact.kind !== "download") return [buildArtifactVerificationAction(artifact)];
    return [
      buildDownloadWaitAction(
        artifact.path,
        "The requested download artifact was not found on disk after upstream reported completion.",
      ),
    ];
  });
}

function buildConfirmationActions(
  options: AgentBrowserNextActionsOptions,
): AgentBrowserNextAction[] {
  if (!options.confirmationId) return [];
  return [
    buildNextToolAction({
      args: ["confirm", options.confirmationId],
      id: "approve-confirmation",
      reason: "Approve the pending upstream confirmation when the requested action is safe.",
      safety: "Only confirm after reviewing the guarded action shown in the result.",
    }),
    buildNextToolAction({
      args: ["deny", options.confirmationId],
      id: "deny-confirmation",
      reason:
        "Deny the pending upstream confirmation when the guarded action is unsafe or unintended.",
    }),
  ];
}

function buildRefreshRefActions(options: AgentBrowserNextActionsOptions): AgentBrowserNextAction[] {
  const staleRefNote =
    options.failureCategory === "stale-ref"
      ? " Any click that rerenders a React list can recycle refs; re-snapshot before the next ref action even without navigation."
      : "";
  return [
    buildNextToolAction({
      args: ["snapshot", "-i"],
      id: "refresh-interactive-refs",
      reason: "Get current interactive refs before retrying the element action." + staleRefNote,
      safety: "Prefer a current @ref or a stable find locator; do not retry stale refs blindly.",
    }),
  ];
}

function buildDownloadRetryActions(
  options: AgentBrowserNextActionsOptions,
): AgentBrowserNextAction[] {
  const retryPath = getDownloadRetryPath(options.args, options.savedFilePath);
  return [
    buildNextToolAction({
      args: retryPath ? ["wait", "--download", retryPath] : ["wait", "--download"],
      id: "wait-for-download",
      reason: "Wait for the browser download and let the wrapper verify saved-file metadata.",
      safety: DOWNLOAD_WAIT_SAFETY,
    }),
  ];
}

function getTimeoutInspectionReason(textAssertion: boolean, command: string | undefined): string {
  if (textAssertion)
    return "Inspect the current page after the text assertion failed before concluding the expected text is absent.";
  if (command === "wait")
    return "Inspect the current page after the wait condition timed out before retrying with a different selector or timeout.";
  return "Inspect the current page after the timed-out browser operation.";
}

function buildTimeoutActions(options: AgentBrowserNextActionsOptions): AgentBrowserNextAction[] {
  const isWait = options.command === "wait";
  const textAssertion = isWait && options.args?.includes("--text") === true;
  const urlAssertion = isWait && options.args?.includes("--url") === true;
  const actions = [
    buildNextToolAction({
      args: ["snapshot", "-i"],
      id: textAssertion ? "inspect-after-text-assertion-failure" : "inspect-after-timeout",
      reason: getTimeoutInspectionReason(textAssertion, options.command),
      safety: textAssertion
        ? "Read-only snapshot; use current refs or visible text from this page before retrying the assertion."
        : "Read-only snapshot; do not assume the timed-out interaction completed.",
    }),
  ];
  if (!urlAssertion) return actions;
  return [
    ...actions,
    buildNextToolAction({
      args: ["open", "about:blank"],
      id: "fresh-session-after-url-wait-timeout",
      reason:
        "If a preceding click or form submit reported success but the page never navigated, upstream click dispatch may have silently missed (observed with agent-browser 0.34 after many spaced commands); replace about:blank with the target URL and replay the flow as one batch in a fresh session instead of retrying the wait.",
      safety:
        "Abandons the current browser session; capture page evidence with the inspect action first, and only abandon when the wait target is not simply wrong or slow.",
      sessionMode: "fresh",
    }),
  ];
}

function buildNavigationErrorActions(
  options: AgentBrowserNextActionsOptions,
): AgentBrowserNextAction[] {
  if (!isOpenNavigationCommand(options.command)) return [];
  return [
    buildNextToolAction({
      args: ["get", "url"],
      id: "inspect-page-after-navigation-error",
      reason: "Check which page, if any, remains active after the navigation or network error.",
      safety:
        "Read-only URL inspection; verify connectivity and the target URL before retrying navigation.",
    }),
  ];
}

function buildTabGoneActions(): AgentBrowserNextAction[] {
  return [
    buildNextToolAction({
      args: ["tab", "list"],
      id: AGENT_BROWSER_RECOVERY_NEXT_ACTION_IDS.tabGoneListTabs,
      reason: "The pinned bound tab is gone; inspect remaining tabs before acting on a neighbor.",
      safety:
        "Read-only. Prefer a listed tab id, label, or CDP targetId, or open a new tab to rebind.",
    }),
    buildNextToolAction({
      args: ["tab", "new"],
      id: AGENT_BROWSER_RECOVERY_NEXT_ACTION_IDS.tabGoneNewTab,
      reason: "Bind a fresh tab after tab_gone instead of continuing on another session's page.",
      safety:
        "Opens a new tab in this session and rebinds the pin; pass a URL if you know the intended page.",
    }),
  ];
}

function buildTabDriftActions(options: AgentBrowserNextActionsOptions): AgentBrowserNextAction[] {
  if (options.recovery?.kind === "about-blank" || options.recovery?.kind === "tab-drift") return [];
  return [
    buildNextToolAction({
      args: ["tab", "list"],
      id: AGENT_BROWSER_RECOVERY_NEXT_ACTION_IDS.genericTabDriftListTabs,
      reason: "Inspect available tabs before selecting the intended target.",
      safety:
        "Read-only. Retry snapshot only after selecting or confirming the intended stable tab.",
    }),
  ];
}

const FAILURE_NEXT_ACTION_BUILDERS = new Map<AgentBrowserFailureCategory, NextActionsBuilder>([
  ["artifact-missing", buildMissingArtifactActions],
  ["confirmation-required", buildConfirmationActions],
  ["stale-ref", buildRefreshRefActions],
  ["selector-not-found", buildRefreshRefActions],
  ["selector-unsupported", buildRefreshRefActions],
  ["download-not-verified", buildDownloadRetryActions],
  ["timeout", buildTimeoutActions],
  ["upstream-error", buildNavigationErrorActions],
  ["tab-gone", buildTabGoneActions],
  ["tab-drift", buildTabDriftActions],
]);

function buildFailureNextActions(
  options: AgentBrowserNextActionsOptions,
): AgentBrowserNextAction[] {
  if (options.failureCategory === undefined) return [];
  return FAILURE_NEXT_ACTION_BUILDERS.get(options.failureCategory)?.(options) ?? [];
}

function buildPendingRecordingActions(
  options: AgentBrowserNextActionsOptions,
): AgentBrowserNextAction[] {
  if (!(options.artifacts ?? []).some(isPendingRecordingArtifact)) return [];
  return [
    buildNextToolAction({
      args: ["record", "stop"],
      id: "stop-pending-recording",
      reason:
        "Stop the active recording so the requested video can be finalized and verified on disk.",
      safety:
        "The file remains pending until record stop succeeds; verify details.artifactVerification afterward.",
    }),
  ];
}

export function buildAgentBrowserNextActions(
  options: AgentBrowserNextActionsOptions,
): AgentBrowserNextAction[] | undefined {
  const outcomeActions =
    options.resultCategory === "success"
      ? buildSuccessNextActions(options)
      : buildFailureNextActions(options);
  const actions = [
    ...(options.recovery ? buildRecoveryNextActions(options.recovery) : []),
    ...buildElectronNextActions(options),
    ...outcomeActions,
    ...buildPendingRecordingActions(options),
  ];
  return applySessionToNextActions(actions.length > 0 ? actions : undefined, options.sessionName);
}
