import assert from "node:assert/strict";

import type { Validator } from "@earendil-works/pi-schema";

import type { RuntimeValue } from "../../profile/extensions/lib/runtime-values.ts";

export function assertValid<Value>(
  validator: Validator<Value>,
  value: RuntimeValue,
  label = "value",
): Value {
  const result = validator.validate(value);
  if (result.ok) return result.value;
  const details = result.errors.map((error) => `${error.path} ${error.message}`).join("; ");
  throw new assert.AssertionError({ message: `${label} does not match its schema: ${details}` });
}
