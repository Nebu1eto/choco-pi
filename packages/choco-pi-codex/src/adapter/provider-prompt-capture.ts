import { isBoundaryArray } from "@choco-pi/code-mode/runtime-values";
import type { BoundaryValue } from "@choco-pi/code-mode/runtime-values";
import type { AdapterState } from "./activation/state.ts";
import {
  isObjectValue,
  isStringValue,
  type BoundaryRecord,
} from "@choco-pi/code-mode/tools/boundary";

function providerSystemPrompt(payload: BoundaryRecord): string | undefined {
  if (isStringValue(payload.instructions)) return payload.instructions;
  const input = payload.input;
  if (!isBoundaryArray(input)) return undefined;
  for (const item of input) {
    if (!isObjectValue(item) || item.role !== "developer") continue;
    const content = item.content;
    if (!isBoundaryArray(content)) continue;
    const text = content
      .filter((part) => isObjectValue(part) && part.type === "input_text")
      .map((part) => (isObjectValue(part) ? part.text : undefined))
      .filter((part): part is string => isStringValue(part))
      .join("\n");
    if (text !== "") return text;
  }
  return undefined;
}

export function captureActiveProviderSystemPrompt(
  payload: BoundaryValue,
  state: AdapterState,
): void {
  if (!isObjectValue(payload)) return;
  const instructions = providerSystemPrompt(payload);
  if (instructions !== undefined) state.activeProviderSystemPrompt = instructions;
}
