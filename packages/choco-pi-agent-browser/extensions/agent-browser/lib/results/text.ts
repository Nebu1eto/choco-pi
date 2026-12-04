import type { RuntimeValue } from "@choco-pi/shared/runtime-values";

import { hasRuntimeType, isRuntimeArray } from "../parsing.ts";

function convertToString(value: RuntimeValue, visitedArrays: Set<RuntimeValue[]>): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (hasRuntimeType(value, "string")) return value;
  if (
    hasRuntimeType(value, "number") ||
    hasRuntimeType(value, "boolean") ||
    hasRuntimeType(value, "bigint") ||
    hasRuntimeType(value, "symbol")
  )
    return value.toString();
  if (isRuntimeArray(value)) {
    if (visitedArrays.has(value)) return "";
    visitedArrays.add(value);
    const text = value
      .map((item) =>
        item === null || item === undefined ? "" : convertToString(item, visitedArrays),
      )
      .join(",");
    visitedArrays.delete(value);
    return text;
  }
  if (
    value instanceof Error ||
    value instanceof Date ||
    value instanceof RegExp ||
    hasRuntimeType(value, "function")
  )
    return String(value);
  return Object.prototype.toString.call(value);
}

export function formatAsStringConversion(value: RuntimeValue): string {
  return convertToString(value, new Set());
}

export function stringifyUnknown(value: RuntimeValue): string {
  if (hasRuntimeType(value, "string")) return value;
  if (hasRuntimeType(value, "number") || hasRuntimeType(value, "boolean")) return String(value);
  if (value === null || value === undefined) return "";
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return formatAsStringConversion(value);
  }
}

export function countLines(text: string): number {
  return text.length === 0 ? 0 : text.split("\n").length;
}

export function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(1, maxChars - 1))}…`;
}

export function compareRefIds(left: string, right: string): number {
  const leftMatch = /^(?:[a-zA-Z]+)?(\d+)$/.exec(left);
  const rightMatch = /^(?:[a-zA-Z]+)?(\d+)$/.exec(right);
  if (leftMatch && rightMatch) {
    return Number(leftMatch[1]) - Number(rightMatch[1]);
  }
  return left.localeCompare(right);
}
