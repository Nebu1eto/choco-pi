import { arr, bool, compile, map, num, obj, opt, str, tuple } from "@earendil-works/pi-schema";
import { assignOptionalProperties } from "./optional-properties.ts";
import type { RuntimeGuard } from "../tools/runtime-values.ts";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { writeFileAtomicAsync } from "./atomic-write.ts";
import { FS_FAN_OUT_LIMIT, mapBounded } from "./bounded-map.ts";
import { getProjectDataDirAsync } from "./file-utils.ts";
import { readJsonCacheAsync } from "./json-cache-read.ts";
import type { PersistedReadGuardState } from "./read-guard.ts";
import type { PersistedWidgetState } from "./widget-state.ts";

export const STATE_VERSION = 1;

export interface PersistedSessionState {
  version: number;
  sessionId: string;
  savedAt: number;
  widget: PersistedWidgetState;
  readGuard?: PersistedReadGuardState;
}

const WidgetDiagnosticSchema = obj(
  {
    severity: str(),
    semantic: opt(str()),
    message: str(),
    line: opt(num()),
    col: opt(num()),
    rule: opt(str()),
    tool: opt(str()),
    uri: opt(str()),
    flagged: opt(bool()),
    observedAt: opt(num()),
    stale: opt(bool()),
    staleReason: opt(str()),
  },
  { open: true },
);

const PersistedWidgetFileSchema = obj(
  {
    filePath: str(),
    runners: arr(
      tuple([str(), obj({ status: str(), count: num(), durationMs: opt(num()) }, { open: true })]),
    ),
    formatters: arr(tuple([str(), obj({ changed: bool(), success: bool() }, { open: true })])),
    diagnostics: arr(WidgetDiagnosticSchema),
    allDiagnostics: arr(WidgetDiagnosticSchema),
    diagnosticCounts: obj({ blocking: num(), errors: num(), warnings: num() }, { open: true }),
    hasFinalDiagnosticsSnapshot: bool(),
    touchedAt: num(),
  },
  { open: true },
);

const ReadRecordSchema = obj(
  {
    filePath: str(),
    requestedOffset: num(),
    requestedLimit: num(),
    effectiveOffset: num(),
    effectiveLimit: num(),
    expandedByLsp: bool(),
    enclosingSymbol: opt(
      obj({ name: str(), kind: str(), startLine: num(), endLine: num() }, { open: true }),
    ),
    lineHashes: opt(map(str())),
    contentBinding: opt(
      obj({ hash: str(), fullFile: bool(), offset: num(), limit: num() }, { open: true }),
    ),
    turnIndex: num(),
    writeIndex: num(),
    timestamp: num(),
    source: opt(str()),
  },
  { open: true },
);

const isPersistedSessionState: RuntimeGuard<PersistedSessionState> = compile(
  obj(
    {
      version: num(),
      sessionId: str(),
      savedAt: num(),
      widget: obj(
        {
          version: num(),
          sessionLanguages: arr(str()),
          files: arr(PersistedWidgetFileSchema),
        },
        { open: true },
      ),
      readGuard: opt(
        obj({ version: num(), reads: arr(tuple([str(), arr(ReadRecordSchema)])) }, { open: true }),
      ),
    },
    { open: true },
  ),
).check;

export type SessionStartMode = "fork" | "keep" | "clean" | "maybe-rehydrate";

export function sessionStartMode(
  reason: string | undefined,
  hasPendingForkSnapshot: boolean,
): SessionStartMode {
  if (reason === "fork" && hasPendingForkSnapshot) return "fork";
  if (reason === "reload") return "keep";
  if (reason === "new") return "clean";
  return "maybe-rehydrate";
}

async function sessionsDir(cwd: string): Promise<string> {
  return path.join(await getProjectDataDirAsync(cwd), "sessions");
}

function sessionFileName(sessionId: string): string {
  const safe = sessionId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 200);
  return `${safe}.json`;
}

export async function saveSessionState(
  cwd: string,
  sessionId: string | undefined,
  widget: PersistedWidgetState,
  readGuard?: PersistedReadGuardState,
): Promise<void> {
  if (!sessionId?.trim()) return;
  try {
    const dir = await sessionsDir(cwd);
    await fs.mkdir(dir, { recursive: true });
    const payload: PersistedSessionState = assignOptionalProperties(
      { version: STATE_VERSION, sessionId, savedAt: Date.now(), widget },
      readGuard,
      () => ({ readGuard }),
    );
    await writeFileAtomicAsync(path.join(dir, sessionFileName(sessionId)), JSON.stringify(payload));
  } catch {}
}

export async function dropStaleFiles(
  widget: PersistedWidgetState,
  savedAt: number,
): Promise<PersistedWidgetState> {
  const checked = await mapBounded(widget.files, FS_FAN_OUT_LIMIT, async (file) => {
    try {
      const st = await fs.stat(file.filePath);
      return st.mtimeMs <= savedAt + 1 ? file : undefined;
    } catch {
      return undefined;
    }
  });
  return {
    ...widget,
    files: checked.filter((f): f is PersistedWidgetState["files"][number] => f !== undefined),
  };
}

export async function loadSessionState(
  cwd: string,
  sessionId: string | undefined,
): Promise<PersistedSessionState | undefined> {
  if (!sessionId?.trim()) return undefined;
  const file = path.join(await sessionsDir(cwd), sessionFileName(sessionId));
  return readJsonCacheAsync<PersistedSessionState>(file, (parsed) =>
    isPersistedSessionState(parsed) && parsed.version === STATE_VERSION ? parsed : undefined,
  );
}
