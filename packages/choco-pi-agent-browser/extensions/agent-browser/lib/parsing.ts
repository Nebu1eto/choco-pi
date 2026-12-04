import {
  isBigInt,
  isBoolean,
  isFunction,
  isNumber,
  isObject,
  isString,
  isSymbol,
  type RuntimeValue,
} from "@choco-pi/shared/runtime-values";

export { isString, type RuntimeValue };

export interface RuntimeRecord<Value> {
  [key: string]: Value;
}

interface RuntimeTypeMap {
  bigint: bigint;
  boolean: boolean;
  function: Function;
  number: number;
  object: object | null;
  string: string;
  symbol: symbol;
  undefined: undefined;
}

export function hasRuntimeType<Value, Kind extends keyof RuntimeTypeMap>(
  value: Value,
  kind: Kind,
): value is Value & RuntimeTypeMap[Kind] {
  switch (kind) {
    case "bigint":
      return isBigInt(value);
    case "boolean":
      return isBoolean(value);
    case "function":
      return isFunction(value);
    case "number":
      return isNumber(value);
    case "object":
      return isObject(value);
    case "string":
      return isString(value);
    case "symbol":
      return isSymbol(value);
    case "undefined":
      return value === undefined;
    default:
      return false;
  }
}

export function parseJsonForRedaction(text: string): RuntimeValue {
  const parsed: unknown = JSON.parse(text);
  return parsed;
}

export function isRecord<Value>(value: Value): value is Value & RuntimeRecord<RuntimeValue> {
  return isObject(value) && value !== null;
}

export function isRuntimeArray<Value>(value: Value): value is Value & RuntimeValue[] {
  return Array.isArray(value);
}

export function isAbsentOr<Value>(value: Value, isValid: (present: Value) => boolean): boolean {
  return value === undefined || isValid(value);
}

export function parsePositiveInteger(rawValue: string | undefined): number | undefined {
  if (rawValue === undefined) return undefined;
  const normalizedValue = rawValue.trim();
  if (!/^\d+$/.test(normalizedValue)) return undefined;
  const parsedValue = Number(normalizedValue);
  if (!Number.isSafeInteger(parsedValue) || parsedValue <= 0) return undefined;
  return parsedValue;
}
