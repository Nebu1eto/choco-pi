import type { RuntimeValue as HostRuntimeValue } from "@choco-pi/shared/runtime-values";
import { isJsonObject } from "@choco-pi/shared/json";
import { map, unknown, unsafe } from "@earendil-works/pi-schema";

export {
  isFunction as isRuntimeFunction,
  isNumber as isRuntimeNumber,
  isObject as isRuntimeObject,
  isString as isRuntimeString,
} from "@choco-pi/shared/runtime-values";

export type RuntimeValue = string | number | boolean | bigint | symbol | object | null | undefined;

export interface ProtocolDictionary {
  [key: string]: ProtocolValue | undefined;
}

export type ProtocolValue = string | number | boolean | null | ProtocolDictionary | ProtocolValue[];

export type RuntimeGuard<Value extends HostRuntimeValue> = (
  value: HostRuntimeValue,
) => value is Value;

export const UnverifiedProtocolDictionarySchema = unsafe<ProtocolDictionary>(map(unknown()));

export function isProtocolDictionary<Value>(value: Value): value is Value & ProtocolDictionary {
  return isJsonObject(value);
}

export function isRuntimeUndefined<T>(value: T): value is T & undefined {
  return value === undefined;
}
