import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import type { DetailObject } from "../extension-config.ts";
import { isBooleanValue, isNumberValue, isStringValue } from "../value-guards.ts";

export function detailString(details: DetailObject, key: string): string | undefined {
  const value = details[key];
  return isStringValue(value) ? value : undefined;
}

export function detailNumber(details: DetailObject, key: string): number | undefined {
  const value = details[key];
  return isNumberValue(value) ? value : undefined;
}

export function detailBoolean(details: DetailObject, key: string): boolean | undefined {
  const value = details[key];
  return isBooleanValue(value) ? value : undefined;
}

export function detailStringList(details: DetailObject, key: string): string[] | undefined {
  const value = details[key];
  if (!Array.isArray(value)) return undefined;
  const strings = value.filter(isStringValue);
  return strings.length === value.length ? strings : undefined;
}

export function firstTextContent(result: AgentToolResult<DetailObject>): string {
  return result.content.find((part) => part.type === "text")?.text ?? "";
}

export function truncatePreview(text: string, maxChars: number): string {
  return text.length > maxChars ? text.slice(0, maxChars) + "..." : text;
}

export function truncateDisplay(text: string, maxChars: number): string {
  return text.length > maxChars ? text.slice(0, maxChars - 3) + "..." : text;
}
