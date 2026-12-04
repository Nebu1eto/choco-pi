import { type JsonData, parseJsonValue } from "@choco-pi/shared/json";

export type FigmaScalar = string | number | boolean | null | undefined;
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

export function isObjectValue(value: FigmaValue): value is FigmaRecord | FigmaValue[] {
  return Array.isArray(value) || isFigmaRecord(value);
}

export function isPropertyContainer(value: FigmaValue): value is FigmaRecord {
  return value !== null && Object(value) === value;
}
