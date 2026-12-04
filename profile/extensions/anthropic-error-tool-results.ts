import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  isRuntimeArray,
  isRuntimeRecord,
  isString,
  type RuntimeProperty,
  type RuntimeRecord,
  type RuntimeValue,
} from "./lib/runtime-values.ts";

function describeOmittedBlock(block: RuntimeProperty): string {
  const type = isRuntimeRecord(block) && isString(block.type) ? block.type : "non-text";
  const source = isRuntimeRecord(block) && isRuntimeRecord(block.source) ? block.source : undefined;
  const mediaType = source && isString(source.media_type) ? ` ${source.media_type}` : "";
  return `[${type}${mediaType} content omitted: Anthropic accepts only text in error tool results]`;
}

function sanitizeToolResult(block: RuntimeProperty): RuntimeProperty {
  if (!isRuntimeRecord(block) || block.type !== "tool_result" || block.is_error !== true)
    return block;
  const content = block.content;
  if (!isRuntimeArray(content)) return block;
  if (content.every((item) => isRuntimeRecord(item) && item.type === "text")) return block;
  const record: RuntimeRecord = block;
  return {
    ...record,
    content: content.map((item) =>
      isRuntimeRecord(item) && item.type === "text"
        ? item
        : { type: "text", text: describeOmittedBlock(item) },
    ),
  };
}

export function sanitizeErrorToolResults(payload: RuntimeValue): RuntimeRecord | undefined {
  if (!isRuntimeRecord(payload) || !isRuntimeArray(payload.messages)) return undefined;
  let changed = false;
  const messages = payload.messages.map((message) => {
    if (!isRuntimeRecord(message) || !isRuntimeArray(message.content)) return message;
    const original: readonly RuntimeProperty[] = message.content;
    const content = original.map(sanitizeToolResult);
    if (content.every((block, index) => block === original[index])) return message;
    changed = true;
    return { ...message, content };
  });
  if (!changed) return undefined;
  return { ...payload, messages };
}
export default function anthropicErrorToolResults(pi: ExtensionAPI): void {
  pi.on("before_provider_request", (event) => sanitizeErrorToolResults(event.payload));
}
