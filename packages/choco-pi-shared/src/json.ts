import {
  isBoolean,
  isFiniteNumber,
  isNumber,
  isRuntimeRecord,
  isString,
  type RuntimeRecord,
  type RuntimeValue,
} from "./runtime-values.ts";

/** Strict JSON data: what `JSON.parse` yields, with finite numbers only and no `undefined`. */
export type JsonData = null | boolean | number | string | JsonData[] | JsonObject;

/** A JSON object whose values are strict JSON data. */
export type JsonObject = { [key: string]: JsonData };

type JsonLocation = { readonly parent: JsonLocation | undefined; readonly key: string };

type WalkStep =
  | {
      readonly kind: "visit";
      readonly value: RuntimeValue;
      readonly location: JsonLocation | undefined;
    }
  | { readonly kind: "leave"; readonly container: RuntimeValue };

type VisitOutcome =
  | { readonly kind: "leaf" }
  | { readonly kind: "container"; readonly children: readonly WalkStep[] }
  | { readonly kind: "violation"; readonly problem: string };

const LEAF: VisitOutcome = { kind: "leaf" };

/**
 * Whether `value` is strict JSON data: `null`, a boolean, a finite number, a string, a dense array or a plain object
 * (prototype `Object.prototype` or `null`) of strict JSON data, without cycles. Shared references are allowed. The walk
 * is iterative, so arbitrarily deep values never exhaust the call stack.
 */
export function isJsonData<Value>(value: Value): value is Value & JsonData {
  return describeJsonDataViolation(value) === undefined;
}

/** Whether `value` is a plain object of strict JSON data; see `isJsonData`. */
export function isJsonObject<Value>(value: Value): value is Value & JsonObject {
  return isPlainObject(value) && isJsonData(value);
}

/**
 * Why `value` is not strict JSON data, naming the offending place as a JSON pointer (`<problem> at /a/0`); `undefined`
 * when it is strict JSON data. Iterative like `isJsonData`.
 */
export function describeJsonDataViolation(value: RuntimeValue): string | undefined {
  const ancestors = new Set<RuntimeValue>();
  const pending: WalkStep[] = [{ kind: "visit", value, location: undefined }];
  for (let step = pending.pop(); step !== undefined; step = pending.pop()) {
    if (step.kind === "leave") {
      ancestors.delete(step.container);
      continue;
    }
    const outcome = visit(step.value, step.location, ancestors);
    if (outcome.kind === "violation") return withLocation(outcome.problem, step.location);
    if (outcome.kind === "leaf") continue;
    ancestors.add(step.value);
    pending.push({ kind: "leave", container: step.value });
    for (let index = outcome.children.length - 1; index >= 0; index -= 1) {
      const child = outcome.children[index];
      if (child !== undefined) pending.push(child);
    }
  }
  return undefined;
}

/**
 * Parses JSON text into strict JSON data. Throws `SyntaxError` for malformed text and for a number literal outside
 * the finite range (`1e400`), which `JSON.parse` would turn into an infinity. Deep input never exhausts the stack.
 */
export function parseJsonValue(text: string): JsonData {
  const parsed: unknown = JSON.parse(text);
  if (isJsonData(parsed)) return parsed;
  throw new SyntaxError(
    `JSON text is not finite JSON data: ${String(describeJsonDataViolation(parsed))}`,
  );
}

/** A deep copy of `value`; stack-safe for deep data. */
export function cloneJsonData(value: JsonData): JsonData {
  return parseJsonValue(JSON.stringify(value));
}

/** `value` itself when it is a JSON object, else `undefined`; a shallow narrowing, since `value` is already data. */
export function jsonObjectOf(value: JsonData | undefined): JsonObject | undefined {
  if (value === undefined || value === null || Array.isArray(value)) return undefined;
  if (isString(value) || isBoolean(value) || isNumber(value)) return undefined;
  return value;
}

function visit(
  value: RuntimeValue,
  location: JsonLocation | undefined,
  ancestors: ReadonlySet<RuntimeValue>,
): VisitOutcome {
  if (value === null || isBoolean(value) || isString(value)) return LEAF;
  if (isFiniteNumber(value)) return LEAF;
  if (isNumber(value))
    return { kind: "violation", problem: `${String(value)} is not a finite number` };
  if (!Array.isArray(value) && !isPlainObject(value)) {
    return { kind: "violation", problem: `${describeNonJson(value)} is not JSON data` };
  }
  if (ancestors.has(value)) return { kind: "violation", problem: "circular reference" };
  if (Array.isArray(value)) return arrayChildren(value, location);
  return { kind: "container", children: objectChildren(value, location) };
}

function arrayChildren(
  items: readonly RuntimeValue[],
  location: JsonLocation | undefined,
): VisitOutcome {
  const children: WalkStep[] = [];
  for (let index = 0; index < items.length; index += 1) {
    if (!Object.hasOwn(items, index)) {
      return { kind: "violation", problem: `array hole at index ${String(index)}` };
    }
    children.push(childStep(items[index], location, String(index)));
  }
  return { kind: "container", children };
}

function objectChildren(entries: RuntimeRecord, location: JsonLocation | undefined): WalkStep[] {
  return Object.keys(entries).map((key) => childStep(entries[key], location, key));
}

function childStep(value: RuntimeValue, parent: JsonLocation | undefined, key: string): WalkStep {
  return { kind: "visit", value, location: { parent, key } };
}

function isPlainObject<Value>(value: Value): value is Value & RuntimeRecord {
  if (!isRuntimeRecord(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function describeNonJson(value: RuntimeValue): string {
  if (value === undefined) return "undefined";
  const tag = Object.prototype.toString.call(value).slice("[object ".length, -1);
  return isRuntimeRecord(value) ? `${tag} instance` : tag.toLowerCase();
}

function withLocation(problem: string, location: JsonLocation | undefined): string {
  const keys: string[] = [];
  for (let current = location; current !== undefined; current = current.parent) {
    keys.push(current.key.replaceAll("~", "~0").replaceAll("/", "~1"));
  }
  return keys.length === 0 ? problem : `${problem} at /${keys.reverse().join("/")}`;
}
