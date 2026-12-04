import assert from "node:assert/strict";
import { isJsonObject, type JsonField, type JsonObject } from "../../src/json.ts";
import { decodeHelperActResult } from "../../src/platform/helper-contracts.ts";
import type { HelperActResult } from "../../src/platform/types.ts";

export function objectResult(value: JsonField): JsonObject {
  assert.ok(isJsonObject(value), "helper result must be a JSON object");
  return value;
}

export function actResult(value: JsonField): HelperActResult {
  return decodeHelperActResult("act", value);
}
