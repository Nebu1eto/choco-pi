import type { BoundaryRecord, BoundaryValue } from "../boundary.ts";
import {
  isBoundaryArray,
  isBigIntValue,
  isBooleanValue,
  isFunctionValue,
  isNumberValue,
  isObjectValue,
  isStringValue,
  isSymbolValue,
  stringifyJson,
} from "../boundary.ts";
import { isNumber } from "@choco-pi/shared/runtime-values";
import type { RuntimeToolResult, RuntimeToolTrace } from "./types.ts";

const MAX_TRACE_TEXT_CHARS = 32_768;
const MAX_TRACE_DETAILS_CHARS = 65_536;
const MAX_SERIALIZED_NODES = 4_096;

export function toolResultFromValue(value: BoundaryValue): RuntimeToolResult {
  return {
    content: [
      {
        type: "text",
        text: isStringValue(value) ? value : safeStringify(value, "(non-serializable tool result)"),
      },
    ],
  };
}

export function cloneTrace(trace: RuntimeToolTrace): RuntimeToolTrace {
  const budget: SerializationBudget = { remaining: Number.MAX_SAFE_INTEGER, depth: 1 };
  const cloned: RuntimeToolTrace = {
    id: trace.id,
    name: trace.name,
    input: sanitizeValue(trace.input, budget),
    status: trace.status,
  };
  if ("label" in trace) cloned.label = trace.label;
  if ("result" in trace) cloned.result = trace.result && cloneToolResult(trace.result, budget);
  if ("error" in trace) cloned.error = trace.error;
  return cloned;
}

function cloneToolResult(
  result: RuntimeToolResult,
  budget: SerializationBudget,
): RuntimeToolResult {
  const cloned: RuntimeToolResult = { content: result.content.map((item) => ({ ...item })) };
  if ("details" in result) cloned.details = sanitizeValue(result.details, { ...budget, depth: 2 });
  return cloned;
}

export function boundRuntimeToolResult(
  result: RuntimeToolResult,
  imageCharsRemaining: number,
): RuntimeToolResult {
  let textRemaining = MAX_TRACE_TEXT_CHARS;
  let imageRemaining = imageCharsRemaining;
  let omittedImages = 0;
  const content: RuntimeToolResult["content"] = [];
  for (const item of result.content) {
    if (item.type === "text" && isStringValue(item.text)) {
      const text = truncateTraceText(item.text, textRemaining);
      textRemaining = Math.max(0, textRemaining - text.length);
      if (text) content.push({ ...item, text });
      continue;
    }
    if (item.type === "image" && isStringValue(item.data)) {
      if (item.data.length <= imageRemaining) {
        imageRemaining -= item.data.length;
        content.push({ ...item });
      } else {
        omittedImages += 1;
      }
      continue;
    }
  }
  if (omittedImages > 0) {
    content.push({
      type: "text",
      text: `[${omittedImages} nested image${omittedImages === 1 ? "" : "s"} omitted from trace]`,
    });
  }
  const bounded: RuntimeToolResult = { content };
  if (result.details !== undefined) {
    bounded.details = sanitizeValue(result.details, {
      remaining: MAX_TRACE_DETAILS_CHARS,
    });
  }
  return bounded;
}

export function truncateTraceText(text: string, remaining: number): string {
  if (remaining <= 0) return "";
  if (text.length <= remaining) return text;
  const marker = "\n[Trace output truncated]";
  return `${text.slice(0, Math.max(0, remaining - marker.length))}${marker}`;
}

export function sanitizeTraceInput(value: BoundaryValue, maxChars: number): BoundaryValue {
  return sanitizeValue(value, { remaining: maxChars });
}

interface SerializationBudget {
  remaining: number;
  nodesRemaining?: number;
  seen?: WeakSet<object>;
  depth?: number;
}

function chargeNode(budget: SerializationBudget): boolean {
  const nodesRemaining = budget.nodesRemaining ?? MAX_SERIALIZED_NODES;
  if (nodesRemaining <= 0 || budget.remaining <= 0) return false;
  budget.nodesRemaining = nodesRemaining - 1;
  budget.remaining = Math.max(0, budget.remaining - 1);
  return true;
}

function sanitizeNumber(value: number, budget: SerializationBudget): BoundaryValue {
  budget.remaining = Math.max(0, budget.remaining - 8);
  return Number.isFinite(value) ? value : String(value);
}

function sanitizeString(value: string, budget: SerializationBudget): string {
  const available = Math.max(0, budget.remaining);
  budget.remaining -= Math.min(value.length, available);
  return value.length <= available
    ? value
    : `${value.slice(0, Math.max(0, available - 21))}[value truncated]`;
}

function absorbChildBudget(budget: SerializationBudget, childBudget: SerializationBudget): void {
  budget.remaining = childBudget.remaining;
  budget.nodesRemaining = childBudget.nodesRemaining ?? 0;
}

function sanitizeArray(
  value: readonly BoundaryValue[],
  budget: SerializationBudget,
  childBudget: SerializationBudget,
): BoundaryValue[] {
  const output: BoundaryValue[] = [];
  for (const item of value) {
    if (budget.remaining <= 0) {
      output.push("[values omitted]");
      break;
    }
    output.push(sanitizeValue(item, childBudget));
    absorbChildBudget(budget, childBudget);
  }
  return output;
}

function sanitizeObject(
  value: BoundaryRecord,
  budget: SerializationBudget,
  childBudget: SerializationBudget,
): BoundaryValue {
  const output: BoundaryRecord = {};
  let entries: Array<[string, BoundaryValue]>;
  try {
    entries = Object.entries(value);
  } catch {
    return "[unavailable object]";
  }
  for (const [key, entry] of entries) {
    if (budget.remaining <= 0) {
      output.trace_truncated = true;
      break;
    }
    childBudget.remaining = Math.max(0, childBudget.remaining - key.length - 1);
    output[key] = sanitizeValue(entry, childBudget);
    absorbChildBudget(budget, childBudget);
  }
  return output;
}

function sanitizeContainer(value: BoundaryValue, budget: SerializationBudget): BoundaryValue {
  const depth = budget.depth ?? 0;
  if (depth >= 12) return "[depth limit]";
  if (!isBoundaryArray(value) && !isObjectValue(value))
    return isNumber(value) ? String(value) : "[unavailable value]";
  const seen = budget.seen ?? new WeakSet<object>();
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  const childBudget = { ...budget, seen, depth: depth + 1 };
  if (isBoundaryArray(value)) return sanitizeArray(value, budget, childBudget);
  if (value instanceof Date) return value.toISOString();
  return sanitizeObject(value, budget, childBudget);
}

function sanitizeValue(value: BoundaryValue, budget: SerializationBudget): BoundaryValue {
  if (!chargeNode(budget)) return "[value limit]";
  if (value === null || value === undefined || isBooleanValue(value)) return value;
  if (isNumberValue(value)) return sanitizeNumber(value, budget);
  if (isBigIntValue(value) || isSymbolValue(value) || isFunctionValue(value))
    return sanitizeValue(String(value), budget);
  if (isStringValue(value)) return sanitizeString(value, budget);
  return sanitizeContainer(value, budget);
}

function safeStringify(value: BoundaryValue, fallback: string): string {
  try {
    return stringifyJson(sanitizeValue(value, { remaining: MAX_TRACE_TEXT_CHARS })) ?? fallback;
  } catch {
    return fallback;
  }
}
