import { compile, lit, obj, type Static, str, union } from "@earendil-works/pi-schema";
import * as path from "node:path";
import { isString, type LspBoundaryValue } from "./runtime-guards.ts";

type HostBoundaryValue = LspBoundaryValue;
interface HostObject {
  path?: HostBoundaryValue;
  codeMode?: HostBoundaryValue;
  traces?: HostBoundaryValue;
  name?: HostBoundaryValue;
  status?: HostBoundaryValue;
  input?: HostBoundaryValue;
  result?: HostBoundaryValue;
  content?: HostBoundaryValue;
  details?: HostBoundaryValue;
  isError?: HostBoundaryValue;
  createdFiles?: HostBoundaryValue;
  changedFiles?: HostBoundaryValue;
}

const ContentItemSchema = union([
  obj({ type: lit("text"), text: str() }, { open: true }),
  obj({ type: lit("image"), data: str(), mimeType: str() }, { open: true }),
]);
type ContentItem = Static<typeof ContentItemSchema>;
const isContentItem = compile(ContentItemSchema).check;

interface CodeModeDetails {
  codeMode: true;
  traces: HostBoundaryValue[];
}

interface CompletedTraceResult extends HostObject {
  content: HostBoundaryValue[];
}

interface CompletedTrace {
  name: string;
  status: "done";
  input?: HostBoundaryValue;
  result: CompletedTraceResult;
}

function isHostObject(value: HostBoundaryValue): value is HostObject {
  return (
    value !== null &&
    Object(value) === value &&
    !Array.isArray(value) &&
    !(value instanceof Function)
  );
}

function parseCodeModeDetails(value: HostBoundaryValue): CodeModeDetails | undefined {
  if (!isHostObject(value) || value.codeMode !== true || !Array.isArray(value.traces)) {
    return undefined;
  }
  return { codeMode: true, traces: value.traces };
}

function parseCompletedTrace(value: HostBoundaryValue): CompletedTrace | undefined {
  if (!isHostObject(value) || !isString(value.name)) return undefined;
  if (!isHostObject(value.result) || !Array.isArray(value.result.content)) return undefined;
  const hasChanges =
    value.status === "done" ||
    (value.name === "apply_patch" && isPartlyAppliedPatch(value.result.details));
  if (!hasChanges) return undefined;
  return {
    name: value.name,
    status: "done",
    input: value.input,
    result: {
      content: value.result.content,
      details: value.result.details,
      isError: value.result.isError,
    },
  };
}

export interface DispatchableToolResult {
  toolName: "edit" | "write";
  input: { path: string } & HostObject;
  content: ContentItem[];
  details?: unknown;
  isError?: boolean;
}

function absolutePath(filePath: string, cwd: string): string {
  return path.isAbsolute(filePath) ? filePath : path.resolve(cwd, filePath);
}

function stringItems(value: HostBoundaryValue): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => isString(item)) : [];
}

function editOrWriteResult(
  trace: CompletedTrace,
  toolName: "edit" | "write",
  content: ContentItem[],
  cwd: string,
): DispatchableToolResult | undefined {
  if (!isHostObject(trace.input)) return undefined;
  const inputPath = trace.input.path;
  if (!isString(inputPath)) return undefined;
  return {
    toolName,
    input: { ...trace.input, path: absolutePath(inputPath, cwd) },
    content,
    details: trace.result.details,
    isError: trace.result.isError === true,
  };
}

function isPartlyAppliedPatch(details: HostBoundaryValue): boolean {
  return isHostObject(details) && details.status === "partial_failure";
}

function applyPatchResults(
  trace: CompletedTrace,
  content: ContentItem[],
  cwd: string,
): DispatchableToolResult[] {
  const patchDetails = trace.result.details;
  if (!isHostObject(patchDetails)) return [];
  if (patchDetails.status !== "success" && !isPartlyAppliedPatch(patchDetails)) return [];
  const patchResult = patchDetails.result;
  if (!isHostObject(patchResult)) return [];
  const created = new Set(stringItems(patchResult.createdFiles));
  const changed = stringItems(patchResult.changedFiles);
  return [...new Set([...changed, ...created])].map((filePath) => ({
    toolName: created.has(filePath) ? "write" : "edit",
    input: { path: absolutePath(filePath, cwd) },
    content,
    details: patchDetails,
  }));
}

interface MutationSourceEvent {
  toolName?: string;
  input?: HostBoundaryValue;
  content?: HostBoundaryValue;
  details?: HostBoundaryValue;
  isError?: boolean;
}

function toolTraces(event: MutationSourceEvent): HostBoundaryValue[] {
  if (event.toolName !== "apply_patch") return parseCodeModeDetails(event.details)?.traces ?? [];
  if (event.isError === true && !isPartlyAppliedPatch(event.details)) return [];
  return [{ name: event.toolName, status: "done", input: event.input, result: event }];
}

export function codeModeMutationToolResults(
  event: MutationSourceEvent,
  cwd: string,
): DispatchableToolResult[] {
  const events: DispatchableToolResult[] = [];
  for (const value of toolTraces(event)) {
    const trace = parseCompletedTrace(value);
    if (!trace) continue;
    const content = trace.result.content.filter((item): item is ContentItem => isContentItem(item));
    if (trace.name === "edit" || trace.name === "write") {
      const result = editOrWriteResult(trace, trace.name, content, cwd);
      if (result) events.push(result);
      continue;
    }
    if (trace.name === "apply_patch") events.push(...applyPatchResults(trace, content, cwd));
  }
  return events;
}
