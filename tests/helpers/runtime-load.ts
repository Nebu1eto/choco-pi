import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { compile, map, unknown, type Validator } from "@earendil-works/pi-schema";
import { jsonObjectOf, parseJsonValue, type JsonObject } from "@choco-pi/shared/json";
import {
  isFunction,
  isString,
  type RuntimeFunction,
  type RuntimeValue,
} from "@choco-pi/shared/runtime-values";

const ModuleNamespace = compile(map(unknown()));

export function isRuntimeFunction(value: RuntimeValue): value is RuntimeFunction {
  return isFunction(value);
}

export function hasFunctions<Name extends string>(
  value: RuntimeValue,
  names: readonly Name[],
): value is Record<Name, RuntimeFunction> {
  return ModuleNamespace.check(value) && names.every((name) => isFunction(value[name]));
}

/** Asserts that `value` is a promise, which a dynamically loaded async function must return, and awaits it. */
export async function awaitedPromise(value: RuntimeValue, label: string): Promise<RuntimeValue> {
  assert.ok(value instanceof Promise, `${label} returns a promise`);
  const settled: unknown = await value;
  return settled;
}

export function assertStringArray(
  value: RuntimeValue,
  message?: string,
): asserts value is string[] {
  assert.ok(Array.isArray(value) && value.every((item) => isString(item)), message);
}

export function bodyText(body: BodyInit | null | undefined): string {
  if (body === null || body === undefined) return String(body);
  if (isString(body)) return body;
  if (body instanceof URLSearchParams) return body.toString();
  return Object.prototype.toString.call(body);
}

export function fetchInputText(input: string | URL | Request): string {
  if (isString(input)) return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

export function parseJsonRecord(text: string): JsonObject {
  const parsed = jsonObjectOf(parseJsonValue(text));
  assert.ok(parsed, "expected a JSON object");
  return parsed;
}

export function parseJsonAs<Parsed>(validator: Validator<Parsed>, text: string): Parsed {
  const parsed: unknown = JSON.parse(text);
  assert.ok(validator.check(parsed), `unexpected JSON shape: ${text}`);
  return parsed;
}

export async function readJsonRecord(file: string): Promise<JsonObject> {
  return parseJsonRecord(await readFile(file, "utf8"));
}

export function globalPropertyValue(key: PropertyKey): RuntimeValue {
  const value: unknown = Object.getOwnPropertyDescriptor(globalThis, key)?.value;
  return value;
}

export function ownPropertyValue(owner: RuntimeValue, key: PropertyKey): RuntimeValue {
  if (owner === null || owner === undefined) return undefined;
  const value: unknown = Object.getOwnPropertyDescriptor(owner, key)?.value;
  return value;
}

export async function importModuleRecord(specifier: string): Promise<Record<string, RuntimeValue>> {
  const loaded: unknown = await import(specifier);
  assert.ok(ModuleNamespace.check(loaded), `${specifier} did not load a module namespace`);
  return loaded;
}
