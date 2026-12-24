import type { BoundaryValue } from "../boundary.ts";
import { isBoundaryArray, isObjectValue, isStringValue, stringifyJson } from "../boundary.ts";
import { numericSessionId } from "./trace-sessions.ts";
import { sanitizeTraceInput } from "./trace-values.ts";
import type { RuntimeToolResult, RuntimeToolTrace } from "./types.ts";

export const MAX_PERSISTED_TRACE_CHARS = 256_000;
export const TRACE_DETAILS_OMITTED = "[trace details omitted due to per-cell budget]";
export const TRACE_INPUT_OMITTED = "[trace input omitted due to per-cell budget]";
const COMPACT_TEXT_CHARS = 1_024;
const COMPACT_INPUT_CHARS = 512;
const COMPACT_ERROR_CHARS = 2_048;

export interface BudgetedTraces {
  traces: RuntimeToolTrace[];
  droppedTraceCount: number;
}

type TraceCompaction = (trace: RuntimeToolTrace) => RuntimeToolTrace;

const COMPACTIONS: readonly TraceCompaction[] = [
  omitDetails,
  truncateContent,
  shrinkInput,
  omitInput,
  truncateError,
];

export function budgetPersistedTraces(
  traces: readonly RuntimeToolTrace[],
  maxChars: number = MAX_PERSISTED_TRACE_CHARS,
): BudgetedTraces {
  const compacted = [...traces];
  const sizes = compacted.map(serializedLength);
  let total = serializedArrayLength(sizes);
  for (const compaction of COMPACTIONS) {
    if (total <= maxChars) break;
    const largestFirst = [...compacted.entries()].sort(
      ([a], [b]) => (sizes[b] ?? 0) - (sizes[a] ?? 0) || a - b,
    );
    for (const [index, current] of largestFirst) {
      if (total <= maxChars) break;
      const currentSize = sizes[index] ?? 0;
      const next = compaction(current);
      const nextSize = serializedLength(next);
      if (nextSize >= currentSize) continue;
      compacted[index] = next;
      sizes[index] = nextSize;
      total -= currentSize - nextSize;
    }
  }
  let droppedTraceCount = 0;
  while (total > maxChars && compacted.length > 0) {
    const index = leastNeededTraceIndex(compacted);
    compacted.splice(index, 1);
    const [removedSize = 0] = sizes.splice(index, 1);
    total -= removedSize + (compacted.length > 0 ? 1 : 0);
    droppedTraceCount += 1;
  }
  return { traces: compacted, droppedTraceCount };
}

function serializedLength(trace: RuntimeToolTrace): number {
  return stringifyJson(trace)?.length ?? 0;
}

export function leastNeededTraceIndex(traces: readonly RuntimeToolTrace[]): number {
  return Math.max(
    0,
    traces.findIndex(({ name }) => name !== "apply_patch" && name !== "edit" && name !== "write"),
  );
}

function serializedArrayLength(sizes: readonly number[]): number {
  const separators = Math.max(0, sizes.length - 1);
  return sizes.reduce((total, size) => total + size, 2 + separators);
}

function compactText(text: string, maxChars: number): string {
  if (maxChars <= 2) return "";
  if (text.length <= maxChars && JSON.stringify(text).length <= maxChars) return text;
  const marker = "\n[Trace output truncated]";
  let remaining = maxChars - JSON.stringify(marker).length;
  if (remaining < 0) return "";
  let end = 0;
  for (const character of text) {
    remaining -= JSON.stringify(character).length - 2;
    if (remaining < 0) break;
    end += character.length;
  }
  return text.slice(0, end) + marker;
}

function omittedValue(original: BoundaryValue, marker: string): BoundaryValue {
  const sessionId = numericSessionId(original);
  return sessionId === undefined ? marker : { session_id: sessionId, omitted: marker };
}

function withInputContext(compacted: BoundaryValue, original: BoundaryValue): BoundaryValue {
  if (!isObjectValue(original)) return compacted;
  const fields: Record<string, string | number> = {};
  const sessionId = numericSessionId(original);
  if (sessionId !== undefined) fields.session_id = sessionId;
  for (const key of ["path", "workdir", "cwd", "working_directory"]) {
    const value = original[key];
    if (isStringValue(value) && value.length <= COMPACT_INPUT_CHARS) fields[key] = value;
  }
  if (Object.keys(fields).length === 0) return compacted;
  return isObjectValue(compacted) ? { ...compacted, ...fields } : { ...fields, omitted: compacted };
}

function omitDetails(trace: RuntimeToolTrace): RuntimeToolTrace {
  const result = trace.result;
  if (result?.details === undefined) return trace;
  const { details } = result;
  if (
    trace.name === "apply_patch" &&
    isObjectValue(details) &&
    (details.status === "success" || details.status === "partial_failure") &&
    isObjectValue(details.result)
  ) {
    const files: Record<string, string[]> = {};
    for (const key of ["changedFiles", "createdFiles"]) {
      const value = details.result[key];
      if (!isBoundaryArray(value)) continue;
      const paths = [...value].filter(isStringValue);
      if (paths.length > 0) files[key] = paths;
    }
    const { status } = details;
    return { ...trace, result: { ...result, details: { status, result: files } } };
  }
  return {
    ...trace,
    result: { ...result, details: omittedValue(result.details, TRACE_DETAILS_OMITTED) },
  };
}

function truncateContent(trace: RuntimeToolTrace): RuntimeToolTrace {
  const result = trace.result;
  if (!result) return trace;
  let remaining = COMPACT_TEXT_CHARS;
  let omittedImages = 0;
  const content: RuntimeToolResult["content"] = [];
  for (const item of result.content) {
    if (item.type === "image") {
      omittedImages += 1;
      continue;
    }
    const text = compactText(item.text, remaining);
    remaining -= JSON.stringify(text).length;
    if (text) content.push({ type: "text", text });
  }
  if (omittedImages > 0) {
    content.push({
      type: "text",
      text: `[${omittedImages} nested image${omittedImages === 1 ? "" : "s"} omitted from trace due to per-cell budget]`,
    });
  }
  return { ...trace, result: { ...result, content } };
}

function shrinkInput(trace: RuntimeToolTrace): RuntimeToolTrace {
  const input = withInputContext(sanitizeTraceInput(trace.input, COMPACT_INPUT_CHARS), trace.input);
  if (isStringValue(input)) return { ...trace, input: compactText(input, COMPACT_INPUT_CHARS) };
  if ((stringifyJson(input)?.length ?? 0) > COMPACT_INPUT_CHARS) return omitInput(trace);
  return { ...trace, input };
}

function omitInput(trace: RuntimeToolTrace): RuntimeToolTrace {
  return { ...trace, input: withInputContext(TRACE_INPUT_OMITTED, trace.input) };
}

function truncateError(trace: RuntimeToolTrace): RuntimeToolTrace {
  if (trace.error === undefined) return trace;
  return { ...trace, error: compactText(trace.error, COMPACT_ERROR_CHARS) };
}
