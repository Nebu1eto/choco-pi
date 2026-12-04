import { compile, str } from "@earendil-works/pi-schema";

const stringCheck = compile(str()).check;

/** Top-level runtime value type replacing `unknown` for explicit boundary narrowing without `any`. */
export type RuntimeValue = {} | null | undefined;

export function recordOf<Key extends PropertyKey, Value>() {
  return (entries: Record<Key, Value>): Record<Key, Value> => entries;
}

export function propertiesWhen<Properties extends {}>(
  include: RuntimeValue,
  createProperties: () => Properties,
): Partial<Properties> {
  if (include) return createProperties();
  return {};
}

/** Exhaustive `typeof` tag union returned by `runtimeTypeOf`. */
export type RuntimeTypeName =
  | "bigint"
  | "boolean"
  | "function"
  | "number"
  | "object"
  | "string"
  | "symbol"
  | "undefined";

export function isBigInt<Value>(value: Value): value is Value & bigint {
  const boxed: unknown = Object(value);
  return boxed !== value && boxed instanceof BigInt;
}

export function isBoolean<Value>(value: Value): value is Value & boolean {
  return value === true || value === false;
}

/** Callable a runtime value is known to be after `isFunction`; its arguments and result stay unchecked. */
export type RuntimeFunction = (...args: RuntimeValue[]) => RuntimeValue;

type AnyCallable = (...args: never) => RuntimeValue;

/**
 * What `isFunction` narrows `Value` to: the callable members of a declared union, or `Value & RuntimeFunction` when
 * the declared type names no callable member (`RuntimeValue`, `unknown`, an object type).
 */
export type CallableNarrowing<Value> = [Extract<Value, AnyCallable>] extends [never]
  ? Value & RuntimeFunction
  : Extract<Value, AnyCallable>;

/** Whether `value` is a function; narrows it to a type the caller can invoke. */
export function isFunction<Value>(value: Value): value is CallableNarrowing<Value> {
  return value instanceof Function;
}

/** Whether `value` is any number primitive, including `NaN` and the infinities. Use `isFiniteNumber` for data. */
export function isNumber<Value>(value: Value): value is Value & number {
  return (
    Number.isFinite(value) ||
    Number.isNaN(value) ||
    Object.is(value, Number.POSITIVE_INFINITY) ||
    Object.is(value, Number.NEGATIVE_INFINITY)
  );
}

/** Whether `value` is a finite number primitive: the numbers JSON can carry. */
export function isFiniteNumber<Value>(value: Value): value is Value & number {
  return Number.isFinite(value);
}

export function isObject<Value>(value: Value): value is Value & (object | null) {
  return value === null || (Object(value) === value && !(value instanceof Function));
}

/**
 * A property value read from a host object: any JavaScript value, split into the categories a caller must narrow.
 * Arrays and other objects are views whose contents are again unchecked.
 */
export type RuntimeProperty =
  | undefined
  | null
  | boolean
  | number
  | bigint
  | string
  | symbol
  | RuntimeFunction
  | readonly RuntimeProperty[]
  | RuntimeRecord;

/** Shallow read-only view of a host object's string-keyed properties. It certifies nothing about the values. */
export type RuntimeRecord = { readonly [key: string]: RuntimeProperty };

/**
 * Whether `value` is a non-null, non-array, non-function object, so its properties can be read by name. Class
 * instances pass: this is no evidence that `value` is JSON; use `isJsonData` from `@choco-pi/shared/json` for that.
 */
export function isRuntimeRecord<Value>(value: Value): value is Value & RuntimeRecord {
  return isObject(value) && value !== null && !Array.isArray(value);
}

export function isString<Value>(value: Value): value is Value & string {
  return stringCheck(value);
}

export function isSymbol<Value>(value: Value): value is Value & symbol {
  const boxed: unknown = Object(value);
  return boxed !== value && boxed instanceof Symbol;
}

export function isRuntimeMap(value: RuntimeValue): value is Map<RuntimeValue, RuntimeValue> {
  return value instanceof Map;
}

export function isRuntimeArray(value: RuntimeValue): value is RuntimeValue[] {
  return Array.isArray(value);
}

export function runtimeTypeOf(value: RuntimeValue): RuntimeTypeName {
  if (value === undefined) return "undefined";
  if (isString(value)) return "string";
  if (isNumber(value)) return "number";
  if (isBoolean(value)) return "boolean";
  if (isSymbol(value)) return "symbol";
  if (isBigInt(value)) return "bigint";
  if (isFunction(value)) return "function";
  return "object";
}
