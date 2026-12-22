import { type JsonData, parseJsonValue } from "@choco-pi/shared/json";

type FigmaScalar = string | number | boolean | null | undefined;
export type FigmaValue = FigmaScalar | FigmaValue[] | FigmaRecord;

export interface FigmaRecord {
  [key: string]: FigmaValue;
}

export function parseFigmaJson(text: string): JsonData {
  return parseJsonValue(text);
}

export function figmaString(value: FigmaValue): string {
  if (Array.isArray(value))
    return value
      .map((entry) => (entry === null || entry === undefined ? "" : figmaString(entry)))
      .join(",");
  if (isFigmaRecord(value)) return Object.prototype.toString.call(value);
  return String(value);
}

export function isFigmaRecord(value: FigmaValue): value is FigmaRecord {
  return Object.prototype.toString.call(value) === "[object Object]";
}

export function asFigmaRecord(value: FigmaValue): FigmaRecord {
  return isFigmaRecord(value) ? value : {};
}

export function isStringValue(value: FigmaValue): value is string {
  return Object.prototype.toString.call(value) === "[object String]";
}

export function isFiniteNumberValue(value: FigmaValue): value is number {
  return (
    Object.prototype.toString.call(value) === "[object Number]" && Number.isFinite(Number(value))
  );
}

export function isPropertyContainer(value: FigmaValue): value is FigmaRecord {
  return value !== null && Object(value) === value;
}

export function compactObject(value: FigmaRecord): FigmaRecord | undefined {
  const out: FigmaRecord = {};
  for (const [key, raw] of Object.entries(value)) {
    if (raw === undefined || raw === null) continue;
    if (Array.isArray(raw) && raw.length === 0) continue;
    if (isFigmaRecord(raw) && Object.keys(raw).length === 0) continue;
    out[key] = raw;
  }
  return Object.keys(out).length ? out : undefined;
}

export function getChildren(record: FigmaRecord): FigmaValue[] {
  return Array.isArray(record.children) ? record.children : [];
}

export function normalizeText(value: FigmaValue): string | undefined {
  if (!isStringValue(value)) return undefined;
  const text = value.replace(/\s+/g, " ").trim();
  return text || undefined;
}

export function numberValue(value: FigmaValue): number | undefined {
  return isFiniteNumberValue(value) ? value : undefined;
}

export function stringValue(value: FigmaValue): string | undefined {
  return isStringValue(value) ? value : undefined;
}

export function clampInteger(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.trunc(value)));
}
