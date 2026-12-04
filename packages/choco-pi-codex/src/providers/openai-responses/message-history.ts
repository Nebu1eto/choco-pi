import type { Api, Context, Model } from "@earendil-works/pi-ai";
import {
  isImageGenerationCallBlock,
  isWebSearchCallBlock,
  type ImageGenerationCallBlock,
  type WebSearchCallBlock,
} from "./native-items.ts";

type Message = Context["messages"][number];
type AssistantMessage = Extract<Message, { role: "assistant" }>;
type ToolResultMessage = Extract<Message, { role: "toolResult" }>;
type AssistantBlock = AssistantMessage["content"][number];
type ThinkingBlock = Extract<AssistantBlock, { type: "thinking" }>;
type TextBlock = Extract<AssistantBlock, { type: "text" }>;
type ToolCallBlock = Extract<AssistantBlock, { type: "toolCall" }>;
type InternalAssistantContent = AssistantBlock | ImageGenerationCallBlock | WebSearchCallBlock;
type ToolCallIdNormalizer = (
  id: string,
  targetModel: Model<Api>,
  source: AssistantMessage,
) => string;

interface HistoryNormalization {
  model: Model<Api>;
  normalizeToolCallId: ToolCallIdNormalizer | undefined;
  toolCallIdMap: Map<string, string>;
}

interface AssistantBlockNormalization {
  history: HistoryNormalization;
  source: AssistantMessage;
  isSameModel: boolean;
}

interface ToolResultPairing {
  result: Message[];
  pendingToolCalls: ToolCallBlock[];
  existingToolResultIds: Set<string>;
}

const NON_VISION_USER_IMAGE_PLACEHOLDER = "(image omitted: model does not support images)";
const NON_VISION_TOOL_IMAGE_PLACEHOLDER = "(tool image omitted: model does not support images)";

function replaceImagesWithPlaceholder(
  content: Extract<Message, { role: "user" }> extends { content: infer T }
    ? Exclude<T, string>
    : never,
  placeholder: string,
) {
  const result: Array<
    { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
  > = [];
  let previousWasPlaceholder = false;
  for (const block of content) {
    if (block.type === "image") {
      if (!previousWasPlaceholder) {
        result.push({ type: "text", text: placeholder });
      }
      previousWasPlaceholder = true;
      continue;
    }
    result.push(block);
    previousWasPlaceholder = block.text === placeholder;
  }
  return result;
}

function downgradeUnsupportedImages(
  messages: Context["messages"],
  model: Model<Api>,
): Context["messages"] {
  if (model.input.includes("image")) return messages;
  return messages.map((msg) => {
    if (msg.role === "user" && Array.isArray(msg.content)) {
      return {
        ...msg,
        content: replaceImagesWithPlaceholder(msg.content, NON_VISION_USER_IMAGE_PLACEHOLDER),
      };
    }
    if (msg.role === "toolResult") {
      return {
        ...msg,
        content: replaceImagesWithPlaceholder(msg.content, NON_VISION_TOOL_IMAGE_PLACEHOLDER),
      };
    }
    return msg;
  });
}

function normalizeThinking(
  block: ThinkingBlock,
  isSameModel: boolean,
): ThinkingBlock | TextBlock | undefined {
  if (block.redacted) return isSameModel ? block : undefined;
  if (isSameModel && block.thinkingSignature) return block;
  if (!block.thinking || block.thinking.trim() === "") return undefined;
  return isSameModel ? block : { type: "text", text: block.thinking };
}

function normalizeText(block: TextBlock, isSameModel: boolean): TextBlock {
  return isSameModel ? block : { type: "text", text: block.text };
}

function normalizeToolCall(
  block: ToolCallBlock,
  normalization: AssistantBlockNormalization,
): ToolCallBlock {
  if (normalization.isSameModel) return block;
  const { history, source } = normalization;
  let normalizedToolCall = block;
  if (block.thoughtSignature) {
    normalizedToolCall = { ...block };
    delete normalizedToolCall.thoughtSignature;
  }
  if (!history.normalizeToolCallId) return normalizedToolCall;
  const normalizedId = history.normalizeToolCallId(block.id, history.model, source);
  if (normalizedId === block.id) return normalizedToolCall;
  history.toolCallIdMap.set(block.id, normalizedId);
  return { ...normalizedToolCall, id: normalizedId };
}

function normalizeHostBlock(
  block: AssistantBlock,
  normalization: AssistantBlockNormalization,
): AssistantBlock | undefined {
  if (block.type === "thinking") return normalizeThinking(block, normalization.isSameModel);
  if (block.type === "text") return normalizeText(block, normalization.isSameModel);
  return normalizeToolCall(block, normalization);
}

function normalizeAssistantBlock(
  block: InternalAssistantContent,
  normalization: AssistantBlockNormalization,
): InternalAssistantContent | undefined {
  if (isImageGenerationCallBlock(block) || isWebSearchCallBlock(block)) return block;
  return normalizeHostBlock(block, normalization);
}

function normalizeAssistantMessage(
  message: AssistantMessage,
  history: HistoryNormalization,
): AssistantMessage {
  const normalization: AssistantBlockNormalization = {
    history,
    source: message,
    isSameModel:
      message.provider === history.model.provider &&
      message.api === history.model.api &&
      message.model === history.model.id,
  };
  const content: AssistantMessage["content"] = [];
  const contentWithNativeBlocks: InternalAssistantContent[] = content;
  const sourceBlocks: readonly InternalAssistantContent[] = message.content;
  for (const block of sourceBlocks) {
    const normalized = normalizeAssistantBlock(block, normalization);
    if (normalized) contentWithNativeBlocks.push(normalized);
  }
  return { ...message, content };
}

function remapToolResultId(message: ToolResultMessage, history: HistoryNormalization): Message {
  const normalizedId = history.toolCallIdMap.get(message.toolCallId);
  return normalizedId && normalizedId !== message.toolCallId
    ? { ...message, toolCallId: normalizedId }
    : message;
}

function normalizeMessage(message: Message, history: HistoryNormalization): Message {
  if (message.role === "toolResult") return remapToolResultId(message, history);
  if (message.role === "assistant") return normalizeAssistantMessage(message, history);
  return message;
}

function insertSyntheticToolResults(pairing: ToolResultPairing): void {
  if (pairing.pendingToolCalls.length === 0) return;
  for (const toolCall of pairing.pendingToolCalls) {
    if (pairing.existingToolResultIds.has(toolCall.id)) continue;
    pairing.result.push({
      role: "toolResult",
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      content: [{ type: "text", text: "aborted" }],
      isError: true,
      timestamp: Date.now(),
    });
    pairing.existingToolResultIds.add(toolCall.id);
  }
  pairing.pendingToolCalls = [];
  pairing.existingToolResultIds = new Set();
}

function uniqueToolCalls(message: AssistantMessage): ToolCallBlock[] {
  const seen = new Set<string>();
  return message.content
    .filter((block) => block.type === "toolCall")
    .filter((toolCall) => {
      if (seen.has(toolCall.id)) return false;
      seen.add(toolCall.id);
      return true;
    });
}

function acceptAssistantMessage(pairing: ToolResultPairing, message: AssistantMessage): void {
  insertSyntheticToolResults(pairing);
  if (message.stopReason === "error" || message.stopReason === "aborted") return;
  const toolCalls = uniqueToolCalls(message);
  if (toolCalls.length > 0) {
    pairing.pendingToolCalls = toolCalls;
    pairing.existingToolResultIds = new Set();
  }
  pairing.result.push(message);
}

function acceptToolResult(pairing: ToolResultPairing, message: ToolResultMessage): void {
  const isPending = pairing.pendingToolCalls.some((toolCall) => toolCall.id === message.toolCallId);
  if (!isPending || pairing.existingToolResultIds.has(message.toolCallId)) return;
  pairing.existingToolResultIds.add(message.toolCallId);
  pairing.result.push(message);
}

function acceptMessage(pairing: ToolResultPairing, message: Message): void {
  if (message.role === "assistant") {
    acceptAssistantMessage(pairing, message);
    return;
  }
  if (message.role === "toolResult") {
    acceptToolResult(pairing, message);
    return;
  }
  if (message.role === "user") insertSyntheticToolResults(pairing);
  pairing.result.push(message);
}

function pairToolResults(messages: readonly Message[]): Message[] {
  const pairing: ToolResultPairing = {
    result: [],
    pendingToolCalls: [],
    existingToolResultIds: new Set(),
  };
  for (const message of messages) acceptMessage(pairing, message);
  insertSyntheticToolResults(pairing);
  return pairing.result;
}

export function normalizeResponsesMessageHistory(
  messages: Context["messages"],
  model: Model<Api>,
  normalizeToolCallId?: ToolCallIdNormalizer,
): Context["messages"] {
  const history: HistoryNormalization = {
    model,
    normalizeToolCallId,
    toolCallIdMap: new Map(),
  };
  const normalized = downgradeUnsupportedImages(messages, model).map((message) =>
    normalizeMessage(message, history),
  );
  return pairToolResults(normalized);
}
