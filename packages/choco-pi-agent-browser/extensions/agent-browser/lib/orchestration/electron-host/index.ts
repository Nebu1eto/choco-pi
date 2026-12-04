import { withAttachedBrowserSessionContext } from "../../process.ts";
import { getSessionPageStateKey } from "../../session-page-state.ts";
import type { AgentBrowserToolResult } from "../browser-run/types.ts";
import { runElectronCleanupAction } from "./cleanup-action.ts";
import type { ElectronHostInputOptions } from "./host-options.ts";
import { runElectronListAction } from "./list-action.ts";
import { runElectronProbeAction } from "./probe-action.ts";
import { runElectronStatusAction } from "./status-action.ts";

export type { ElectronLaunchRecord } from "../../electron/launch.ts";
export {
  cleanupActiveElectronHostLaunches,
  cleanupTrackedElectronHostLaunches,
} from "./cleanup-action.ts";
export { restoreElectronLaunchRecordsFromBranch } from "./launch-records.ts";
export { ELECTRON_PROFILE_ISOLATION_DETAILS } from "./profile-isolation.ts";
export { formatElectronProbeFocusedElement } from "./probe-result.ts";

export const ELECTRON_POST_COMMAND_STATUS_SETTLE_MS = 250;

async function handleElectronHostInputInContext(
  options: ElectronHostInputOptions,
): Promise<AgentBrowserToolResult | undefined> {
  const { compiledElectron } = options;
  if (compiledElectron?.action === "list") return runElectronListAction(options, compiledElectron);
  if (compiledElectron?.action === "status")
    return runElectronStatusAction(options, compiledElectron);
  if (compiledElectron?.action === "probe")
    return runElectronProbeAction(options, compiledElectron);
  if (compiledElectron?.action === "cleanup")
    return runElectronCleanupAction(options, compiledElectron);
  return undefined;
}

function getElectronSessionKey(sessionName: string, namespace: string | undefined): string {
  return getSessionPageStateKey(sessionName, namespace) ?? sessionName;
}

function touchesAttachedBrowserSession(options: ElectronHostInputOptions): boolean {
  const { attachedSessionKeys } = options;
  if (
    attachedSessionKeys.has(
      getElectronSessionKey(options.managedSessionName, options.managedSessionNamespace),
    )
  )
    return true;
  return [...options.electronLaunchRecords.values()].some(
    (record) =>
      record.sessionName !== undefined &&
      attachedSessionKeys.has(getElectronSessionKey(record.sessionName, record.namespace)),
  );
}

export async function handleElectronHostInput(
  options: ElectronHostInputOptions,
): Promise<AgentBrowserToolResult | undefined> {
  return withAttachedBrowserSessionContext(touchesAttachedBrowserSession(options), () =>
    handleElectronHostInputInContext(options),
  );
}
