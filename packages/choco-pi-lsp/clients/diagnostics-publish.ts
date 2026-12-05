import { logBusEvent } from "./bus-events-logger.ts";
import { normalizeFilePathLexical } from "./path-utils.ts";
import {
  createLiveBusEmitter,
  recordStaleBusFailure,
  resolveLiveBusEmitter,
  type BusEmitFn,
  type BusEmitGetter,
} from "./live-bus-emitter.ts";
import { isBusPublishEnabled } from "./bus-publish.ts";

export const BUS_DIAGNOSTICS_EVENT = "pilens:diagnostics";
export const BUS_DIAGNOSTICS_VERSION = 1;

export const MAX_DIAGNOSTICS_PER_FILE_EVENT = 12;

export interface PilensDiagnosticEntry {
  ruleId?: string;
  severity: "error" | "warning" | "info" | "hint";
  line?: number;
  col?: number;
  message: string;
  tool: string;
  fixable?: boolean;
}

export interface PilensDiagnosticsFileEntry {
  path: string;
  diagnostics: PilensDiagnosticEntry[];
  truncated?: boolean;
}

export interface PilensDiagnosticsPayload {
  v: typeof BUS_DIAGNOSTICS_VERSION;
  source: "choco-pi-lsp";
  cwd: string;
  seq: number;
  ts: number;
  files: PilensDiagnosticsFileEntry[];
}

const liveEmitter = createLiveBusEmitter();
let hasLoggedFailure = false;
let hasLoggedUnwired = false;
let hasLoggedDisabled = false;
let seqCounter = 0;

const reportedDirtyPaths = new Set<string>();

export function wireDiagnosticsBusEmitter(emitFn: BusEmitFn | undefined): void {
  liveEmitter.wire(emitFn);
}

export function wireDiagnosticsBusEmitterGetter(getter: BusEmitGetter | undefined): void {
  liveEmitter.wireGetter(getter);
}

export function _resetDiagnosticsPublishForTests(): void {
  liveEmitter.reset();
  hasLoggedFailure = false;
  hasLoggedUnwired = false;
  hasLoggedDisabled = false;
  seqCounter = 0;
  reportedDirtyPaths.clear();
}

export interface PublishDiagnosticsFileInput {
  path: string;
  diagnostics: PilensDiagnosticEntry[];
}

export interface PublishDiagnosticsArgs {
  cwd: string;
  files: PublishDiagnosticsFileInput[];
  origin?: "bus";
  dbg?: (msg: string) => void;
}

function capDiagnostics(diagnostics: PilensDiagnosticEntry[]) {
  if (diagnostics.length <= MAX_DIAGNOSTICS_PER_FILE_EVENT) {
    return { capped: diagnostics, truncated: false };
  }
  const errors = diagnostics.filter((d) => d.severity === "error");
  const rest = diagnostics.filter((d) => d.severity !== "error");
  if (errors.length >= MAX_DIAGNOSTICS_PER_FILE_EVENT) {
    return {
      capped: errors.slice(0, MAX_DIAGNOSTICS_PER_FILE_EVENT),
      truncated: true,
    };
  }
  return {
    capped: [...errors, ...rest.slice(0, MAX_DIAGNOSTICS_PER_FILE_EVENT - errors.length)],
    truncated: true,
  };
}

function noteDiagnosticsBusDisabled(cwd: string): void {
  if (hasLoggedDisabled) return;
  hasLoggedDisabled = true;
  logBusEvent({
    event: BUS_DIAGNOSTICS_EVENT,
    outcome: "skipped_disabled",
    cwd: normalizeFilePathLexical(cwd),
  });
}

function noteDiagnosticsBusUnwired(cwd: string): void {
  if (hasLoggedUnwired) return;
  hasLoggedUnwired = true;
  logBusEvent({
    event: BUS_DIAGNOSTICS_EVENT,
    outcome: "skipped_unwired",
    cwd: normalizeFilePathLexical(cwd),
  });
}

function diagnosticsFileEntry(file: PublishDiagnosticsFileInput): PilensDiagnosticsFileEntry {
  const normPath = normalizeFilePathLexical(file.path);
  const { capped, truncated } = capDiagnostics(file.diagnostics);
  if (capped.length > 0) {
    reportedDirtyPaths.add(normPath);
  } else {
    reportedDirtyPaths.delete(normPath);
  }
  const entry: PilensDiagnosticsFileEntry = {
    path: normPath,
    diagnostics: capped,
  };
  if (truncated) entry.truncated = true;
  return entry;
}

function emitDiagnosticsPayload(args: PublishDiagnosticsArgs, busEmit: BusEmitFn): void {
  const fileEntries = args.files.map(diagnosticsFileEntry);
  seqCounter += 1;
  const payload: PilensDiagnosticsPayload = {
    v: BUS_DIAGNOSTICS_VERSION,
    source: "choco-pi-lsp",
    cwd: normalizeFilePathLexical(args.cwd),
    seq: seqCounter,
    ts: Date.now(),
    files: fileEntries,
  };
  busEmit(BUS_DIAGNOSTICS_EVENT, payload);
  hasLoggedFailure = false;
  logBusEvent({
    event: BUS_DIAGNOSTICS_EVENT,
    outcome: "emitted",
    cwd: payload.cwd,
    fileCount: payload.files.length,
    seq: payload.seq,
  });
}

export function publishDiagnostics(args: PublishDiagnosticsArgs): void {
  if (args.origin === "bus") return;
  if (args.files.length === 0) return;
  if (!isBusPublishEnabled()) {
    noteDiagnosticsBusDisabled(args.cwd);
    return;
  }
  const resolution = resolveLiveBusEmitter(liveEmitter, () => ({
    event: BUS_DIAGNOSTICS_EVENT,
    cwd: normalizeFilePathLexical(args.cwd),
  }));
  if (resolution.outcome === "stale-session") return;
  if (resolution.outcome === "unwired") {
    noteDiagnosticsBusUnwired(args.cwd);
    return;
  }
  try {
    emitDiagnosticsPayload(args, resolution.emit);
  } catch (err) {
    logBusEvent({
      event: BUS_DIAGNOSTICS_EVENT,
      outcome: "emit_failed",
      cwd: normalizeFilePathLexical(args.cwd),
      error: String(err),
      ctxSource: resolution.ctxSource,
    });
    if (!hasLoggedFailure) {
      hasLoggedFailure = true;
      recordStaleBusFailure(BUS_DIAGNOSTICS_EVENT, err);
      args.dbg?.(
        `diagnostics-publish: pilens:diagnostics emit failed (further failures suppressed): ${String(err)}`,
      );
    }
  }
}

export function wasPreviouslyReportedDirty(path: string): boolean {
  return reportedDirtyPaths.has(normalizeFilePathLexical(path));
}
