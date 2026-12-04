import { arr, bool, compile, map, num, obj, opt, str, tuple } from "@earendil-works/pi-schema";
import { assignOptionalProperties } from "./optional-properties.ts";
import type { RuntimeGuard } from "../tools/runtime-values.ts";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { writeFileAtomicAsync } from "./atomic-write.ts";
import { getProjectDataDir } from "./file-utils.ts";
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

function sessionsDir(cwd: string): string {
  return path.join(getProjectDataDir(cwd), "sessions");
}

function sessionFilePath(cwd: string, sessionId: string): string {
  const safe = sessionId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 200);
  return path.join(sessionsDir(cwd), `${safe}.json`);
}

export async function saveSessionState(
  cwd: string,
  sessionId: string | undefined,
  widget: PersistedWidgetState,
  readGuard?: PersistedReadGuardState,
): Promise<void> {
  if (!sessionId?.trim()) return;
  try {
    const dir = sessionsDir(cwd);
    await fs.mkdir(dir, { recursive: true });
    const payload: PersistedSessionState = assignOptionalProperties(
      { version: STATE_VERSION, sessionId, savedAt: Date.now(), widget },
      readGuard,
      () => ({ readGuard }),
    );
    const file = sessionFilePath(cwd, sessionId);
    await writeFileAtomicAsync(file, JSON.stringify(payload));
  } catch {}
}

export async function dropStaleFiles(
  widget: PersistedWidgetState,
  savedAt: number,
): Promise<PersistedWidgetState> {
  const checked = await Promise.all(
    widget.files.map(async (file) => {
      try {
        const st = await fs.stat(file.filePath);
        return st.mtimeMs <= savedAt + 1 ? file : undefined;
      } catch {
        return undefined;
      }
    }),
  );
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
  return readJsonCacheAsync<PersistedSessionState>(sessionFilePath(cwd, sessionId), (parsed) =>
    isPersistedSessionState(parsed) && parsed.version === STATE_VERSION ? parsed : undefined,
  );
}
