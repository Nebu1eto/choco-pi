import type { RuntimeValue } from "@choco-pi/shared/runtime-values";

export type JsonPrimitive = boolean | number | string | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];
export interface JsonObject {
  [key: string]: JsonValue | undefined;
}
export type JsonField = JsonValue | undefined;

export function isJsonObject(value: RuntimeValue): value is JsonObject {
  return value !== null && value !== undefined && Object(value) === value && !Array.isArray(value);
}

export function isString(value: RuntimeValue): value is string {
  return (
    value !== null && value !== undefined && Object(value) !== value && value.constructor === String
  );
}

export function isNumber(value: RuntimeValue): value is number {
  return (
    value !== null && value !== undefined && Object(value) !== value && value.constructor === Number
  );
}

export function jsonValueOf(value: JsonField): JsonValue {
  return value ?? null;
}

export function jsonObjectOf(value: JsonField): JsonObject | undefined {
  return isJsonObject(value) ? value : undefined;
}

export function jsonText(value: JsonField): string {
  return isJsonObject(value) || Array.isArray(value) ? JSON.stringify(value) : String(value);
}

export interface CheckedFields<Required> {
  record: JsonObject;
  required: Required;
}

export function checkedFields<Required extends JsonObject>(
  value: RuntimeValue,
  hasRequired: (candidate: JsonObject) => candidate is Required,
): CheckedFields<Required> | undefined {
  if (!isJsonObject(value)) return undefined;
  return hasRequired(value) ? { record: value, required: value } : undefined;
}
