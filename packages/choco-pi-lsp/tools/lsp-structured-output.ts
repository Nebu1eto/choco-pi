import type { RuntimeValue as HostValue } from "@choco-pi/shared/runtime-values";
import { isRuntimeNumber, isRuntimeString } from "./runtime-values.ts";
import { isObjectRecord, type LspDictionaryValue } from "../clients/runtime-guards.ts";
import { toSnakeCaseKeys } from "./output-keys.ts";
import { fileURLToPath, pathToFileURL } from "node:url";

export type LspToolName = "lsp_navigation" | "lsp_diagnostics";

export type LspToolStatus =
  | "success"
  | "empty"
  | "unsupported"
  | "bad_input"
  | "no_server"
  | "lsp_disabled"
  | "filepath_is_directory"
  | "tracked_snapshot"
  | "error";

export type LspToolLocation = {
  uri?: string;
  filePath: string;
  range: {
    start: { line: number; character: number };
    end: { line: number; character: number };
  };
};

export type LspToolEnvelope = {
  tool: LspToolName;
  operation?: string;
  ok: boolean;
  status: LspToolStatus;
  filePath?: string;
  resultCount: number;
  result?: unknown;
  diagnostics?: unknown;
  locations?: LspToolLocation[];
  notes?: string[];
  hints?: string[];
  errors?: string[];
  metadata?: object;
};

type ParsedTextPayload = {
  result?: unknown;
  notes: string[];
  hints: string[];
  errors: string[];
};

export type BuildLspNavigationEnvelopeOptions = {
  operation: string;
  filePath?: string;
  failureKind: string;
  resultCount: number;
  text?: string;
  isError?: boolean;
  details?: object;
};

function asRecord(value: HostValue): Record<string, LspDictionaryValue> | undefined {
  return isObjectRecord(value) ? value : undefined;
}

function finiteNumber(value: HostValue): number | undefined {
  return isRuntimeNumber(value) && Number.isFinite(value) ? value : undefined;
}

export function lspStatusFromFailureKind(failureKind: string): LspToolStatus {
  if (failureKind === "success" || failureKind === "fallback_success") {
    return "success";
  }
  if (failureKind === "empty_result") return "empty";
  if (failureKind === "unsupported") return "unsupported";
  if (
    failureKind === "bad_input" ||
    failureKind === "invalid_operation" ||
    failureKind === "missing_file_path"
  ) {
    return "bad_input";
  }
  if (failureKind === "no_server") return "no_server";
  if (failureKind === "lsp_disabled") return "lsp_disabled";
  if (failureKind === "filepath_is_directory") return "filepath_is_directory";
  if (failureKind === "tracked_snapshot") return "tracked_snapshot";
  return "error";
}

function oneBasedPosition(position: HostValue): { line: number; character: number } | undefined {
  const record = asRecord(position);
  const line = finiteNumber(record?.line);
  const character = finiteNumber(record?.character);
  if (line === undefined || character === undefined) return undefined;
  return { line: Math.floor(line) + 1, character: Math.floor(character) + 1 };
}

function oneBasedRange(range: HostValue): LspToolLocation["range"] | undefined {
  const record = asRecord(range);
  const start = oneBasedPosition(record?.start);
  const end = oneBasedPosition(record?.end);
  if (!start || !end) return undefined;
  return { start, end };
}

function lspToolLocationFromUriRange(
  uri: HostValue,
  range: HostValue,
): LspToolLocation | undefined {
  if (!isRuntimeString(uri) || !uri.startsWith("file:")) return undefined;
  const location = oneBasedRange(range);
  if (!location) return undefined;
  try {
    return { uri, filePath: fileURLToPath(uri), range: location };
  } catch {
    return undefined;
  }
}

function lspToolLocationFromFileRange(
  filePath: string,
  range: HostValue,
): LspToolLocation | undefined {
  if (!filePath || filePath === "(workspace)") return undefined;
  const location = oneBasedRange(range);
  if (!location) return undefined;
  return { uri: pathToFileURL(filePath).href, filePath, range: location };
}

function pushToolLocation(out: LspToolLocation[], uri: HostValue, range: HostValue): void {
  const loc = lspToolLocationFromUriRange(uri, range);
  if (loc) out.push(loc);
}

function collectLocationSummaries(result: HostValue, filePath: string): LspToolLocation[] {
  const out: LspToolLocation[] = [];
  const entries: readonly unknown[] = Array.isArray(result) ? result : [result];
  for (const entry of entries) {
    const record = asRecord(entry);
    if (!record) continue;
    pushToolLocation(out, record.uri, record.range);
    pushToolLocation(out, record.targetUri, record.targetSelectionRange ?? record.targetRange);
    if (!record.uri && !record.targetUri) {
      const local = lspToolLocationFromFileRange(filePath, record.range);
      const alreadyIncluded = out.some((loc) => loc.uri === local?.uri);
      if (local && !alreadyIncluded) out.push(local);
    }
  }
  return out;
}

function collectWorkspaceSymbolLocationSummaries(result: HostValue): LspToolLocation[] {
  const out: LspToolLocation[] = [];
  const entries: readonly unknown[] = Array.isArray(result) ? result : [result];
  for (const entry of entries) {
    const symbol = asRecord(entry);
    const location = asRecord(symbol?.location);
    if (!location) continue;
    pushToolLocation(out, location.uri, location.range);
    pushToolLocation(
      out,
      location.targetUri,
      location.targetSelectionRange ?? location.targetRange,
    );
  }
  return out;
}

function collectCallHierarchyLocationSummaries(
  result: HostValue,
  operation: "incomingCalls" | "outgoingCalls",
): LspToolLocation[] {
  const out: LspToolLocation[] = [];
  const entries: readonly unknown[] = Array.isArray(result) ? result : [result];
  for (const entry of entries) {
    const record = asRecord(entry);
    const item = asRecord(operation === "incomingCalls" ? record?.from : record?.to);
    pushToolLocation(out, item?.uri, item?.selectionRange ?? item?.range);
  }
  return out;
}

export function collectLspToolLocationsForOperation(
  operation: string,
  result: HostValue,
  filePath: string,
): LspToolLocation[] {
  if (
    [
      "definition",
      "typeDefinition",
      "declaration",
      "references",
      "implementation",
      "prepareCallHierarchy",
    ].includes(operation)
  ) {
    return collectLocationSummaries(result, filePath);
  }
  if (operation === "workspaceSymbol") {
    return collectWorkspaceSymbolLocationSummaries(result);
  }
  if (operation === "documentSymbol" || operation === "findSymbol") {
    return collectLocationSummaries(result, filePath);
  }
  if (operation === "incomingCalls" || operation === "outgoingCalls") {
    return collectCallHierarchyLocationSummaries(result, operation);
  }
  return [];
}

function parseBalancedJsonPrefix(text: string): { value: unknown; rest: string } | undefined {
  const trimmed = text.trim();
  const start = trimmed.search(/[[{]/);
  if (start < 0) return undefined;
  const open = trimmed[start];
  const close = open === "[" ? "]" : "}";
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === open) depth += 1;
    if (ch === close) depth -= 1;
    if (depth === 0) {
      try {
        return {
          value: JSON.parse(trimmed.slice(start, i + 1)),
          rest: trimmed.slice(i + 1).trim(),
        };
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

interface PayloadLineBuckets {
  notes: string[];
  hints: string[];
  errors: string[];
}

function sortPayloadLines(
  lines: string[],
  buckets: PayloadLineBuckets,
  recognizeLspErrors: boolean,
): void {
  for (const entry of lines) {
    const line = entry.trim();
    if (!line) continue;
    if (/^Hint:/i.test(line)) buckets.hints.push(line.replace(/^Hint:\s*/i, ""));
    else if (/^Note:/i.test(line)) buckets.notes.push(line.replace(/^Note:\s*/i, ""));
    else if (recognizeLspErrors && /^LSP error:/i.test(line)) buckets.errors.push(line);
    else buckets.notes.push(line);
  }
}

export function parseLspNavigationTextPayload(text: string): ParsedTextPayload {
  const notes: string[] = [];
  const hints: string[] = [];
  const errors: string[] = [];
  const trimmed = text.trim();
  if (!trimmed) return { notes, hints, errors };
  try {
    return { result: JSON.parse(trimmed), notes, hints, errors };
  } catch {}

  const lines = trimmed.split(/\r?\n/);
  let jsonCandidate = trimmed;
  if (/^Note:/i.test(lines[0] ?? "") && lines.length > 1) {
    notes.push((lines.shift() ?? "").replace(/^Note:\s*/i, ""));
    jsonCandidate = lines.join("\n").trim();
  }
  const buckets: PayloadLineBuckets = { notes, hints, errors };
  const parsed = parseBalancedJsonPrefix(jsonCandidate);
  if (parsed) {
    sortPayloadLines(parsed.rest.split(/\r?\n/), buckets, false);
    return { result: parsed.value, notes, hints, errors };
  }
  sortPayloadLines(lines, buckets, true);
  return { notes, hints, errors };
}

export function buildLspNavigationEnvelope(
  options: BuildLspNavigationEnvelopeOptions,
): LspToolEnvelope {
  const parsed = parseLspNavigationTextPayload(options.text ?? "");
  const status = lspStatusFromFailureKind(options.failureKind);
  const result = parsed.result;
  const notes = [...parsed.notes];
  const hints = [...parsed.hints];
  const errors = [...parsed.errors];
  if (options.isError && errors.length === 0 && (options.text ?? "").trim()) {
    errors.push((options.text ?? "").trim());
  }
  const locations = collectLspToolLocationsForOperation(
    options.operation,
    result,
    options.filePath ?? "",
  );
  const envelope: LspToolEnvelope = {
    tool: "lsp_navigation",
    operation: options.operation,
    ok: !options.isError,
    status,
    resultCount: options.resultCount,
    result,
  };
  if (options.filePath !== undefined) envelope.filePath = options.filePath;
  if (locations.length > 0) envelope.locations = locations;
  if (notes.length > 0) envelope.notes = notes;
  if (hints.length > 0) envelope.hints = hints;
  if (errors.length > 0) envelope.errors = errors;
  if (options.details !== undefined) envelope.metadata = options.details;
  return envelope;
}

export function serializeLspToolEnvelope(envelope: LspToolEnvelope, operation?: string): string {
  return JSON.stringify({
    tool: envelope.tool,
    operation: operation ?? envelope.operation,
    ok: envelope.ok,
    status: envelope.status,
    result_count: envelope.resultCount,
    result: envelope.result,
    diagnostics: envelope.diagnostics,
    file_path: envelope.filePath,
    locations: envelope.locations?.map((location) => ({
      uri: location.uri,
      file_path: location.filePath,
      range: location.range,
    })),
    notes: envelope.notes,
    hints: envelope.hints,
    errors: envelope.errors,
    metadata: envelope.metadata === undefined ? undefined : toSnakeCaseKeys(envelope.metadata),
  });
}
