import assert from "node:assert/strict";
import test from "node:test";
import { validateToolArguments, type JsonObject, type ToolCall } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createApplyPatchTool } from "../src/tools/apply-patch/tool.ts";
import { createViewImageTool } from "../src/tools/view-image/tool.ts";

const MALFORMED_JSON_ERROR =
  'Unexpected token } in JSON at position 9\n\nReceived arguments:\n{"input": }';

function hostValidationError(
  tool: ToolDefinition,
  args: JsonObject,
  argumentsError?: string,
): string {
  assert.deepEqual(tool.prepareArguments?.(args), args);
  const call: ToolCall = { type: "toolCall", id: "call-1", name: tool.name, arguments: args };
  if (argumentsError !== undefined) call.argumentsError = argumentsError;
  try {
    validateToolArguments(tool, call);
  } catch (cause: unknown) {
    if (cause instanceof Error) return cause.message;
  }
  return "";
}

for (const [tool, requiredKey] of [
  [createApplyPatchTool(), "input"],
  [createViewImageTool(), "path"],
] as const) {
  test(`${tool.name} keeps the host validation message for unpreparable arguments`, () => {
    assert.equal(
      hostValidationError(tool, { unexpected: 1 }),
      `Validation failed for tool "${tool.name}":\n  - ${requiredKey}: missing\n\nReceived arguments:\n{\n  "unexpected": 1\n}`,
    );
  });

  test(`${tool.name} keeps the host message for malformed tool-call JSON`, () => {
    assert.equal(
      hostValidationError(tool, {}, MALFORMED_JSON_ERROR),
      `Invalid arguments for tool "${tool.name}": ${MALFORMED_JSON_ERROR}`,
    );
  });
}
