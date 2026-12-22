import { type BoundaryValue, isString } from "../../boundary.ts";
import { textBlocks } from "../../pi-rpc/protocol.ts";

export function normalizePiMessageText(content: BoundaryValue): string {
  if (isString(content)) return content;
  return textBlocks(content);
}

export function normalizePiAssistantText(content: BoundaryValue): string {
  return textBlocks(content);
}
