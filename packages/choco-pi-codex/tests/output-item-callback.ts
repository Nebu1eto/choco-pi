import type { BoundaryValue } from "@choco-pi/code-mode/runtime-values";

export type OutputItemCallback = (item: {
  type: string;
  id: string;
  encrypted_content: string;
}) => void;

export function isOutputItemCallback(value: BoundaryValue): value is OutputItemCallback {
  return value instanceof Function;
}
