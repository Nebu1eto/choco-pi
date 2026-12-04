import { num } from "@earendil-works/pi-schema";
import {
  isBigInt,
  isBoolean,
  isFiniteNumber,
  isNumber,
  isRuntimeRecord,
  isString,
  isSymbol,
  type RuntimeValue,
} from "./runtime-values.ts";

type NumOptions = NonNullable<Parameters<typeof num>[0]>;

export function finiteNum(options: NumOptions = {}) {
  return num({ minimum: -Number.MAX_VALUE, maximum: Number.MAX_VALUE, ...options });
}

export function isStringArray(value: RuntimeValue): value is string[] {
  return Array.isArray(value) && value.every((entry) => isString(entry));
}

export function stringValue(value: RuntimeValue): string | undefined {
  return isString(value) ? value : undefined;
}

export function errorMessage(error: RuntimeValue): string {
  if (error instanceof Error) return error.message;
  if (isString(error)) return error;
  if (isRuntimeRecord(error) && isString(error.message)) return error.message;
  if (
    error === null ||
    error === undefined ||
    isNumber(error) ||
    isBoolean(error) ||
    isBigInt(error) ||
    isSymbol(error)
  )
    return String(error);
  return Object.prototype.toString.call(error);
}

export function errorCode(error: RuntimeValue): string | undefined {
  if (!isRuntimeRecord(error)) return undefined;
  return isString(error.code) ? error.code : undefined;
}

export { isBoolean, isFiniteNumber, isString };
