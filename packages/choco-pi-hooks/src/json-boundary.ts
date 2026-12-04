import { type JsonData, jsonObjectOf, parseJsonValue } from "@choco-pi/shared/json";
import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import type { JsonObject, JsonValue } from "./types.ts";

function serializedJson(value: RuntimeValue): JsonData | undefined {
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch {
    return undefined;
  }
  return text === undefined ? undefined : parseJsonValue(text);
}

export function toJsonValue(value: RuntimeValue): JsonValue | undefined {
  return serializedJson(value);
}

export function toJsonObject(value: RuntimeValue): JsonObject {
  return jsonObjectOf(serializedJson(value)) ?? {};
}
