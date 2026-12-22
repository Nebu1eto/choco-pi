import {
  isElectronLaunchOwnedBy,
  isElectronLaunchRecord,
  type ElectronLaunchRecord,
} from "../../electron/launch.ts";
import {
  hasRuntimeType,
  isRecord,
  isRuntimeArray,
  type RuntimeRecord,
  type RuntimeValue,
} from "../../parsing.ts";
import { getActiveElectronRecords } from "../browser-run/session-state.ts";
import type { ElectronHostAction } from "./host-options.ts";

export interface ElectronRecordSelection {
  error?: string;
  records?: ElectronLaunchRecord[];
}

interface ElectronToolDetails {
  electron: RuntimeRecord<RuntimeValue>;
  namespace?: string;
}

function readElectronToolDetails(
  entry: RuntimeRecord<RuntimeValue>,
): ElectronToolDetails | undefined {
  if (entry.type !== "message") return undefined;
  const message = isRecord(entry.message) ? entry.message : undefined;
  if (message?.toolName !== "agent_browser") return undefined;
  const details = isRecord(message.details) ? message.details : undefined;
  const electron = isRecord(details?.electron) ? details.electron : undefined;
  if (!electron) return undefined;
  const namespace = hasRuntimeType(details?.namespace, "string") ? details.namespace : undefined;
  return { electron, namespace };
}

function listRecordedLaunches(electron: RuntimeRecord<RuntimeValue>): ElectronLaunchRecord[] {
  const launch = isElectronLaunchRecord(electron.launch) ? [electron.launch] : [];
  const cleanupRecords =
    isRecord(electron.cleanup) && isRuntimeArray(electron.cleanup.records)
      ? electron.cleanup.records
      : [];
  return [...launch, ...cleanupRecords.filter(isElectronLaunchRecord)];
}

export function restoreElectronLaunchRecordsFromBranch(
  branch: unknown[],
): Map<string, ElectronLaunchRecord> {
  const records = new Map<string, ElectronLaunchRecord>();
  for (const entry of branch) {
    const toolDetails = isRecord(entry) ? readElectronToolDetails(entry) : undefined;
    if (!toolDetails) continue;
    for (const record of listRecordedLaunches(toolDetails.electron))
      records.set(record.launchId, {
        ...record,
        namespace: record.namespace ?? toolDetails.namespace,
      });
  }
  return records;
}

export function selectElectronRecords(
  compiledElectron: ElectronHostAction<"cleanup" | "status">,
  records: Map<string, ElectronLaunchRecord>,
): ElectronRecordSelection {
  if (compiledElectron.launchId) {
    const record = records.get(compiledElectron.launchId);
    return record
      ? { records: [record] }
      : {
          error: `No wrapper-tracked Electron launch found for launch_id ${compiledElectron.launchId}.`,
        };
  }
  if (compiledElectron.all) return { records: getActiveElectronRecords(records) };
  const activeRecords = getActiveElectronRecords(records);
  if (activeRecords.length === 0) return { records: [] };
  if (activeRecords.length > 1)
    return {
      error:
        "Multiple wrapper-tracked Electron launches are active; pass electron.launch_id or electron.all.",
    };
  return { records: activeRecords };
}

export function selectOwnedElectronRecords(
  compiledElectron: ElectronHostAction<"cleanup" | "status">,
  records: Map<string, ElectronLaunchRecord>,
  ownerSessionId: string | undefined,
): ElectronRecordSelection {
  const { launchId } = compiledElectron;
  const requested = launchId ? records.get(launchId) : undefined;
  if (requested && !isElectronLaunchOwnedBy(requested, ownerSessionId))
    return {
      error: `Electron launch ${requested.launchId} is left running: it was launched by another session, or its record does not name the session that launched it. Clean it up from the launching session, or quit the app directly.`,
    };
  const owned = new Map(
    [...records].filter(([, record]) => isElectronLaunchOwnedBy(record, ownerSessionId)),
  );
  return selectElectronRecords(compiledElectron, owned);
}
