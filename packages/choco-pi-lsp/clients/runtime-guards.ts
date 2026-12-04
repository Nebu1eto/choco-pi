import { isRuntimeRecord, isString } from "@choco-pi/shared/runtime-values";
import { num, unknown, type Static } from "@earendil-works/pi-schema";

export {
  isBigInt,
  isBoolean,
  isFiniteNumber,
  isFunction,
  isString,
  isSymbol,
} from "@choco-pi/shared/runtime-values";

const boundarySchema = unknown();
export type LspBoundaryValue = Static<typeof boundarySchema>;
export type LspDictionaryValue = Static<typeof boundarySchema>;

export function isUndefined<T>(value: T): value is T & undefined {
  return value === undefined;
}

export function isNull<T>(value: T): value is T & null {
  return value === null;
}

export function isObjectRecord<T>(value: T): value is T & Record<string, LspBoundaryValue> {
  return isRuntimeRecord(value);
}

export function readObjectProperty(value: LspBoundaryValue, key: string): LspBoundaryValue {
  return isObjectRecord(value) ? value[key] : undefined;
}

export function finite() {
  return num({ minimum: -Number.MAX_VALUE, maximum: Number.MAX_VALUE });
}

export function hasErrorCode<T>(value: T): value is T & { code?: string } {
  return isObjectRecord(value) && (value.code === undefined || isString(value.code));
}

export function isStringArray<T>(value: T): value is T & string[] {
  return Array.isArray(value) && value.every((item) => isString(item));
}
