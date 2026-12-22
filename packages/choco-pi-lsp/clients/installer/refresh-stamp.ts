import { errorCode, errorMessage } from "@choco-pi/shared/value-guards";
import { isRuntimeNumber, isRuntimeString } from "../../tools/runtime-values.ts";
import { isObjectRecord, type LspBoundaryValue } from "../runtime-guards.ts";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { recordDegradationOnce } from "../degradation-ledger.ts";
import { commitDurableStoreAsync } from "../durable-store.ts";
import { logSessionStart } from "../sessionstart-logger.ts";
import { getManagedToolsDir } from "./install-lock.ts";

const STATE_FILENAME = ".refresh-state.json";

const STATE_VERSION = 1;

interface ManagedToolRefreshEntry {
  checkedAt: number;
  version?: string;
  failed?: boolean;
}

export interface ManagedToolRefreshState {
  version: number;
  tools: Record<string, ManagedToolRefreshEntry>;
}

type ManagedToolRefreshStateRead =
  | { status: "ok"; state: ManagedToolRefreshState }
  | { status: "empty"; state: ManagedToolRefreshState }
  | { status: "unreadable"; reason: string };

function emptyState(): ManagedToolRefreshState {
  return { version: STATE_VERSION, tools: {} };
}

function getManagedToolRefreshStatePath(): string {
  return path.join(getManagedToolsDir(), STATE_FILENAME);
}

function parseEntry(value: LspBoundaryValue): ManagedToolRefreshEntry | undefined {
  if (!isObjectRecord(value)) return undefined;
  const { checkedAt, version, failed } = value;
  if (!isRuntimeNumber(checkedAt) || !Number.isFinite(checkedAt)) return undefined;
  return {
    checkedAt,
    ...(isRuntimeString(version) && { version }),
    ...(failed === true && { failed: true }),
  };
}

function parseState(contents: string): ManagedToolRefreshState {
  const parsed: unknown = JSON.parse(contents);
  if (!isObjectRecord(parsed)) {
    throw new Error("refresh-state root is not an object");
  }
  const rawTools = parsed.tools;
  if (!isObjectRecord(rawTools)) {
    throw new Error("refresh-state.tools is not an object");
  }
  const tools: Record<string, ManagedToolRefreshEntry> = {};
  for (const [toolId, value] of Object.entries(rawTools)) {
    const entry = parseEntry(value);
    if (entry) tools[toolId] = entry;
  }
  return { version: STATE_VERSION, tools };
}

export async function readManagedToolRefreshState(): Promise<ManagedToolRefreshStateRead> {
  let contents: string;
  try {
    contents = await fs.readFile(getManagedToolRefreshStatePath(), "utf-8");
  } catch (err) {
    const code = errorCode(err);
    if (code === "ENOENT") return { status: "empty", state: emptyState() };
    return { status: "unreadable", reason: code ?? "read error" };
  }
  try {
    return { status: "ok", state: parseState(contents) };
  } catch (err) {
    return { status: "unreadable", reason: errorMessage(err) };
  }
}

export async function writeRefreshStamp(
  toolId: string,
  entry: ManagedToolRefreshEntry,
): Promise<void> {
  try {
    await fs.mkdir(getManagedToolsDir(), { recursive: true });
    await commitDurableStoreAsync<ManagedToolRefreshState>({
      path: getManagedToolRefreshStatePath(),
      deserialize: (contents) => {
        if (contents === undefined) return emptyState();
        try {
          return parseState(contents);
        } catch {
          return emptyState();
        }
      },
      merge: (disk) => {
        disk.tools[toolId] = entry;
        return disk;
      },
      serialize: (disk) => JSON.stringify(disk, null, 2),
      waitMs: 2000,
      retryMs: 25,
      staleMs: 60_000,
      timeoutMessage: "Timed out waiting for managed-tool refresh-state lock",
      onContention: "skip-log",
      logContention: () => {
        logSessionStart(
          `managed-tool-refresh ${toolId}: stamp deferred because another process owns the lock`,
        );
      },
    });
  } catch (err) {
    recordDegradationOnce({
      kind: "managed-tool-refresh",
      subject: toolId,
      reason: `stamp write failed: ${errorMessage(err)}`,
    });
    logSessionStart(`managed-tool-refresh ${toolId}: stamp write failed (${errorMessage(err)})`);
  }
}

export async function stampManagedToolInstalled(
  toolId: string,
  packageName: string,
  now: number = Date.now(),
): Promise<void> {
  const version = await readInstalledVersion(packageName);
  await writeRefreshStamp(toolId, {
    checkedAt: now,
    ...(version !== undefined && { version }),
  });
}

export async function readInstalledVersion(packageName: string): Promise<string | undefined> {
  try {
    const raw = await fs.readFile(
      path.join(getManagedToolsDir(), "node_modules", packageName, "package.json"),
      "utf-8",
    );
    const parsed: unknown = JSON.parse(raw);
    if (!isObjectRecord(parsed)) return undefined;
    return isRuntimeString(parsed.version) ? parsed.version : undefined;
  } catch {
    return undefined;
  }
}
