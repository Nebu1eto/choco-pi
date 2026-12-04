import assert from "node:assert/strict";
import type { Validator } from "@earendil-works/pi-schema";

export function parseJson<T>(text: string, validator: Validator<T>): T {
  const parsed: unknown = JSON.parse(text);
  assert.ok(validator.check(parsed), `unexpected JSON shape: ${text}`);
  return parsed;
}
