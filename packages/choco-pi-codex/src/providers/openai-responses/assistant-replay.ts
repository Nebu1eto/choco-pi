import { isString } from "@choco-pi/code-mode/value-guards";
import type { Api, AssistantMessage, Model, Tool } from "@earendil-works/pi-ai";
import { arr, bool, compile, map, nul, num, str, union, unknown } from "@earendil-works/pi-schema";
import type { ProtocolValue } from "../openai-codex/types.ts";
import {
  codexAssistantBlocks,
  isImageGenerationCallBlock,
  isWebSearchCallBlock,
  sanitizeImageGenerationCallItem,
  sanitizeWebSearchCallItem,
  type CodexAssistantBlock,
} from "./native-items.ts";
import {
  sanitizeSurrogates,
  type ResponsesAssistantMessageItem,
  type ResponsesCustomToolCallItem,
  type ResponsesFunctionCallItem,
  type ResponsesInputItem,
} from "./request-protocol.ts";
import { parseTextSignature, shortHash } from "./signatures.ts";

type AssistantBlock = AssistantMessage["content"][number];
type ThinkingBlock = Extract<AssistantBlock, { type: "thinking" }>;
type TextBlock = Extract<AssistantBlock, { type: "text" }>;
type ToolCallBlock = Extract<AssistantBlock, { type: "toolCall" }>;

export interface AssistantReplayOptions {
  grammarToolInputProperties?: ReadonlyMap<string, string> | undefined;
  deferredTools?: ReadonlyMap<string, Tool> | undefined;
}

interface AssistantReplay {
  messageIndex: number;
  textBlockIndex: number;
  isSameModel: boolean;
  isDifferentModel: boolean;
  options: AssistantReplayOptions | undefined;
}

const reasoningSignatureValidator = compile(
  union([map(unknown()), arr(unknown()), str(), num(), bool(), nul()]),
);

function parseReasoningSignature(signature: string): ProtocolValue | undefined {
  try {
    const parsed: unknown = JSON.parse(signature);
    return reasoningSignatureValidator.check(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function presentItems(item: ResponsesInputItem | undefined): ResponsesInputItem[] {
  return item ? [item] : [];
}

function replayThinking(block: ThinkingBlock): ResponsesInputItem[] {
  if (!block.thinkingSignature) return [];
  return presentItems(parseReasoningSignature(block.thinkingSignature));
}

function nextAssistantMessageId(replay: AssistantReplay, signatureId: string | undefined): string {
  const fallbackId =
    replay.textBlockIndex === 0
      ? `msg_pi_${replay.messageIndex}`
      : `msg_pi_${replay.messageIndex}_${replay.textBlockIndex}`;
  replay.textBlockIndex++;
  const messageId = signatureId ?? fallbackId;
  return messageId.length > 64 ? `msg_${shortHash(messageId)}` : messageId;
}

function replayText(block: TextBlock, replay: AssistantReplay): ResponsesAssistantMessageItem {
  const signature = parseTextSignature(block.textSignature);
  const item: ResponsesAssistantMessageItem = {
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text: sanitizeSurrogates(block.text), annotations: [] }],
    status: "completed",
    id: nextAssistantMessageId(replay, signature?.id),
  };
  if (signature?.phase) item.phase = signature.phase;
  return item;
}

function replayedToolItemId(
  rawItemId: string | undefined,
  isCustomTool: boolean,
  isDifferentModel: boolean,
): string | undefined {
  const itemId =
    isCustomTool && rawItemId?.startsWith("fc_") ? `ctc_${rawItemId.slice(3)}` : rawItemId;
  if (isDifferentModel && itemId?.startsWith("fc_")) return undefined;
  if (!isCustomTool && !itemId?.startsWith("fc_")) return undefined;
  return itemId;
}

function grammarToolInput(block: ToolCallBlock, inputProperty: string): string {
  const input = block.arguments[inputProperty];
  if (!isString(input)) {
    throw new Error(
      `Grammar tool call "${block.name}" requires argument "${inputProperty}" to be a string.`,
    );
  }
  return input;
}

function replayFunctionCall(callId: string, block: ToolCallBlock): ResponsesFunctionCallItem {
  return {
    type: "function_call",
    call_id: callId,
    name: block.name,
    arguments: JSON.stringify(block.arguments),
  };
}

function replayCustomToolCall(
  callId: string,
  block: ToolCallBlock,
  inputProperty: string,
): ResponsesCustomToolCallItem {
  return {
    type: "custom_tool_call",
    call_id: callId,
    name: block.name,
    input: sanitizeSurrogates(grammarToolInput(block, inputProperty)),
  };
}

function replayToolCall(
  block: ToolCallBlock,
  replay: AssistantReplay,
): ResponsesFunctionCallItem | ResponsesCustomToolCallItem {
  const [callId = "", rawItemId] = block.id.split("|");
  const inputProperty = replay.options?.grammarToolInputProperties?.get(block.name);
  const itemId = replayedToolItemId(
    rawItemId,
    inputProperty !== undefined,
    replay.isDifferentModel,
  );
  const canReplayNamespace =
    replay.isSameModel || replay.options?.deferredTools?.has(block.name) === true;
  const item =
    inputProperty === undefined
      ? replayFunctionCall(callId, block)
      : replayCustomToolCall(callId, block, inputProperty);
  if (itemId) item.id = itemId;
  if (canReplayNamespace && block.namespace !== undefined) item.namespace = block.namespace;
  return item;
}

function replayHostBlock(block: AssistantBlock, replay: AssistantReplay): ResponsesInputItem[] {
  if (block.type === "thinking") return replayThinking(block);
  if (block.type === "text") return [replayText(block, replay)];
  return [replayToolCall(block, replay)];
}

function replayAssistantBlock(
  block: CodexAssistantBlock,
  replay: AssistantReplay,
): ResponsesInputItem[] {
  if (isImageGenerationCallBlock(block)) {
    return presentItems(sanitizeImageGenerationCallItem(block.item));
  }
  if (isWebSearchCallBlock(block)) return presentItems(sanitizeWebSearchCallItem(block.item));
  return replayHostBlock(block, replay);
}

export function replayAssistantMessage<TApi extends Api>(
  message: AssistantMessage,
  messageIndex: number,
  model: Model<TApi>,
  options: AssistantReplayOptions | undefined,
): ResponsesInputItem[] {
  const isSameProviderAndApi = message.provider === model.provider && message.api === model.api;
  const replay: AssistantReplay = {
    messageIndex,
    textBlockIndex: 0,
    isSameModel: isSameProviderAndApi && message.model === model.id,
    isDifferentModel: isSameProviderAndApi && message.model !== model.id,
    options,
  };
  return codexAssistantBlocks(message).flatMap((block) => replayAssistantBlock(block, replay));
}
