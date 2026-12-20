import type { BoundaryValue } from "../boundary.ts";
import { isNumberValue, isObjectValue, stringifyJson } from "../boundary.ts";
import { sanitizeTraceInput, truncateTraceText } from "./trace-values.ts";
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
    for (const [index, current] of compacted.entries()) {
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
    compacted.shift();
    const removedSize = sizes.shift() ?? 0;
    total -= removedSize + (compacted.length > 0 ? 1 : 0);
    droppedTraceCount += 1;
  }
  return { traces: compacted, droppedTraceCount };
}

function serializedLength(trace: RuntimeToolTrace): number {
  return stringifyJson(trace)?.length ?? 0;
}

function serializedArrayLength(sizes: readonly number[]): number {
  const separators = Math.max(0, sizes.length - 1);
  return sizes.reduce((total, size) => total + size, 2 + separators);
}

function numericSessionId(value: BoundaryValue): number | undefined {
  if (isObjectValue(value) && isNumberValue(value.session_id)) return value.session_id;
  return undefined;
}

function omittedValue(original: BoundaryValue, marker: string): BoundaryValue {
  const sessionId = numericSessionId(original);
  return sessionId === undefined ? marker : { session_id: sessionId, omitted: marker };
}

function withSessionId(compacted: BoundaryValue, original: BoundaryValue): BoundaryValue {
  const sessionId = numericSessionId(original);
  if (sessionId === undefined) return compacted;
  if (isObjectValue(compacted)) return { ...compacted, session_id: sessionId };
  return { session_id: sessionId };
}

function omitDetails(trace: RuntimeToolTrace): RuntimeToolTrace {
  const result = trace.result;
  if (result?.details === undefined) return trace;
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
    const text = truncateTraceText(item.text, remaining);
    remaining = Math.max(0, remaining - text.length);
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
  const input = sanitizeTraceInput(trace.input, COMPACT_INPUT_CHARS);
  return { ...trace, input: withSessionId(input, trace.input) };
}

function omitInput(trace: RuntimeToolTrace): RuntimeToolTrace {
  return { ...trace, input: omittedValue(trace.input, TRACE_INPUT_OMITTED) };
}

function truncateError(trace: RuntimeToolTrace): RuntimeToolTrace {
  if (trace.error === undefined || trace.error.length <= COMPACT_ERROR_CHARS) return trace;
  return { ...trace, error: truncateTraceText(trace.error, COMPACT_ERROR_CHARS) };
}
