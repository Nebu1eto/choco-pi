import { isString } from "@choco-pi/code-mode/value-guards";
import {
  getCurrentTools,
  getInitialSystemMessage,
  getSystemMessageText,
  hasNonAdditiveToolChanges,
  renderSystemMessageUpdate,
  resolveTranscript,
  type Api,
  type Model,
  type Tool,
  type TranscriptContext,
  type Usage,
} from "@earendil-works/pi-ai";
import type { ResponseCreateParamsStreaming } from "openai/resources/responses/responses.js";
import type { ProviderOutputItem } from "../openai-codex/types.ts";
import { replayAssistantMessage } from "./assistant-replay.ts";
import { normalizeResponsesMessageHistory } from "./message-history.ts";
import { encryptedWebRunOutputFromDetails, imageDetailForResponses } from "./native-items.ts";
import {
  sanitizeSurrogates,
  type ResponsesInputImage,
  type ResponsesInputItem,
  type ResponsesInputText,
  type ResponsesToolOutput,
} from "./request-protocol.ts";
import { shortHash } from "./signatures.ts";
import { convertResponsesTools, type ConvertResponsesToolsOptions } from "./tool-conversion.ts";
import { normalizeResponsesToolHistory } from "./tool-history.ts";

type Message = TranscriptContext["messages"][number];
type MessageOfRole<Role extends Message["role"]> = Extract<Message, { role: Role }>;

export interface OpenAIResponsesStreamOptions {
  serviceTier?: ResponseCreateParamsStreaming["service_tier"] | undefined;
  grammarToolInputProperties?: ReadonlyMap<string, string> | undefined;
  resolveServiceTier?: (
    responseServiceTier: ResponseCreateParamsStreaming["service_tier"] | undefined,
    requestServiceTier: ResponseCreateParamsStreaming["service_tier"] | undefined,
  ) => ResponseCreateParamsStreaming["service_tier"] | undefined;
  applyServiceTierPricing?: (
    usage: Usage,
    serviceTier: ResponseCreateParamsStreaming["service_tier"] | undefined,
  ) => void;
  onOutputItemDone?: (item: ProviderOutputItem) => void;
}

interface ConvertResponsesMessagesOptions {
  includeSystemPrompt?: boolean | undefined;
  leadingSystemHandled?: boolean | undefined;
  supportsMidConvoSystemMessages?: boolean | undefined;
  grammarToolInputProperties?: ReadonlyMap<string, string> | undefined;
  deferredTools?: ReadonlyMap<string, Tool> | undefined;
  deferredToolsMode?: "additional-tools" | "tool-search" | undefined;
  toolOptions?: ConvertResponsesToolsOptions | undefined;
}

interface MessageConversion {
  model: Model<Api>;
  options: ConvertResponsesMessagesOptions | undefined;
  instructionRole: "developer" | "system";
  includeSystemPrompt: boolean;
}

interface MessagePosition {
  index: number;
  isLeadingSystem: boolean;
}

type MessageConverters = {
  [Role in Message["role"]]: (
    message: MessageOfRole<Role>,
    position: MessagePosition,
    conversion: MessageConversion,
  ) => ResponsesInputItem[];
};

export const CODEX_TOOL_CALL_PROVIDERS = new Set(["openai", "openai-codex", "opencode"]);

interface DeferredToolPlacement {
  immediate: Tool[];
  deferred: Map<string, Tool>;
}

function toolsAddedAfterLeadingSystem(
  context: TranscriptContext,
  immediateNames: ReadonlySet<string>,
): Map<string, Tool> {
  const deferred = new Map<string, Tool>();
  for (const message of context.messages) {
    if (message.role !== "system") continue;
    for (const tool of message.toolsAdded ?? []) {
      if (!immediateNames.has(tool.name)) deferred.set(tool.name, tool);
    }
  }
  return deferred;
}

export function splitDeferredTools(
  context: TranscriptContext,
  enabled: boolean,
): DeferredToolPlacement {
  const anchorsAdditions = enabled && !hasNonAdditiveToolChanges(context.messages);
  const immediate = anchorsAdditions
    ? (getInitialSystemMessage(context.messages)?.toolsAdded ?? [])
    : getCurrentTools(context.messages);
  const immediateNames = new Set(immediate.map((tool) => tool.name));
  const deferred = anchorsAdditions
    ? toolsAddedAfterLeadingSystem(context, immediateNames)
    : new Map<string, Tool>();
  return { immediate, deferred };
}

function normalizeIdPart(part: string): string {
  const sanitized = part.replace(/[^a-zA-Z0-9_-]/g, "_");
  const normalized = sanitized.length > 64 ? sanitized.slice(0, 64) : sanitized;
  return normalized.replace(/_+$/, "");
}

function foreignResponsesItemId(itemId: string): string {
  const normalized = `fc_${shortHash(itemId)}`;
  return normalized.length > 64 ? normalized.slice(0, 64) : normalized;
}

function createToolCallIdNormalizer<TApi extends Api>(
  model: Model<TApi>,
  allowedToolCallProviders: ReadonlySet<string>,
) {
  return (id: string, _targetModel: Model<Api>, source: MessageOfRole<"assistant">): string => {
    if (!allowedToolCallProviders.has(model.provider) || !id.includes("|")) {
      return normalizeIdPart(id);
    }
    const [callId = "", itemId = ""] = id.split("|");
    const isForeignToolCall = source.provider !== model.provider || source.api !== model.api;
    const normalizedItemId = isForeignToolCall
      ? foreignResponsesItemId(itemId)
      : normalizeIdPart(itemId);
    const prefixedItemId = normalizedItemId.startsWith("fc_")
      ? normalizedItemId
      : normalizeIdPart(`fc_${normalizedItemId}`);
    return `${normalizeIdPart(callId)}|${prefixedItemId}`;
  };
}

function instructionItems(
  message: MessageOfRole<"system">,
  position: MessagePosition,
  conversion: MessageConversion,
): ResponsesInputItem[] {
  if (position.isLeadingSystem && !conversion.includeSystemPrompt) return [];
  const content = position.isLeadingSystem
    ? getSystemMessageText(message)
    : renderSystemMessageUpdate(message);
  if (content.length === 0) return [];
  return [{ role: conversion.instructionRole, content: sanitizeSurrogates(content) }];
}

function toolSearchItems(
  deferredTools: readonly Tool[],
  position: MessagePosition,
  toolOptions: ConvertResponsesToolsOptions | undefined,
): ResponsesInputItem[] {
  const names = deferredTools.map((tool) => tool.name);
  const searchCallId = `pi_tool_load_${shortHash(`system:${position.index}:${names.join(",")}`)}`;
  return [
    {
      type: "tool_search_call",
      call_id: searchCallId,
      execution: "client",
      status: "completed",
      arguments: { query: names.join(" "), limit: names.length },
    },
    {
      type: "tool_search_output",
      call_id: searchCallId,
      execution: "client",
      status: "completed",
      tools: convertResponsesTools(deferredTools, { ...toolOptions, deferLoading: true }),
    },
  ];
}

function deferredToolItems(
  message: MessageOfRole<"system">,
  position: MessagePosition,
  options: ConvertResponsesMessagesOptions | undefined,
): ResponsesInputItem[] {
  if (position.isLeadingSystem) return [];
  const deferredTools = (message.toolsAdded ?? []).filter(
    (tool) => options?.deferredTools?.has(tool.name) === true,
  );
  if (deferredTools.length === 0) return [];
  if (options?.deferredToolsMode === "additional-tools") {
    const tools = convertResponsesTools(deferredTools, options.toolOptions);
    return [{ type: "additional_tools", role: "developer", tools }];
  }
  if (options?.deferredToolsMode === "tool-search") {
    return toolSearchItems(deferredTools, position, options.toolOptions);
  }
  return [];
}

function convertSystemMessage(
  message: MessageOfRole<"system">,
  position: MessagePosition,
  conversion: MessageConversion,
): ResponsesInputItem[] {
  return [
    ...instructionItems(message, position, conversion),
    ...deferredToolItems(message, position, conversion.options),
  ];
}

function userContentItem(
  item: Exclude<MessageOfRole<"user">["content"], string>[number],
): ResponsesInputText | ResponsesInputImage {
  if (item.type === "text") return { type: "input_text", text: sanitizeSurrogates(item.text) };
  return {
    type: "input_image",
    detail: imageDetailForResponses(item),
    image_url: `data:${item.mimeType};base64,${item.data}`,
  };
}

function convertUserMessage(message: MessageOfRole<"user">): ResponsesInputItem[] {
  if (isString(message.content)) {
    return [
      {
        role: "user",
        content: [{ type: "input_text", text: sanitizeSurrogates(message.content) }],
      },
    ];
  }
  const content = message.content.map(userContentItem);
  return content.length > 0 ? [{ role: "user", content }] : [];
}

function toolResultImages(message: MessageOfRole<"toolResult">): ResponsesInputImage[] {
  return message.content
    .filter((block) => block.type === "image")
    .map((block) => ({
      type: "input_image",
      detail: imageDetailForResponses(block),
      image_url: `data:${block.mimeType};base64,${block.data}`,
    }));
}

function toolResultOutput(
  message: MessageOfRole<"toolResult">,
  model: Model<Api>,
): ResponsesToolOutput {
  const encryptedWebRunOutput = encryptedWebRunOutputFromDetails(message.details);
  if (encryptedWebRunOutput) {
    return [{ type: "encrypted_content", encrypted_content: encryptedWebRunOutput }];
  }
  const textResult = message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
  const hasText = textResult.length > 0;
  const hasImages = message.content.some((block) => block.type === "image");
  if (!hasImages || !model.input.includes("image")) {
    return sanitizeSurrogates(hasText ? textResult : "(see attached image)");
  }
  const textItems: ResponsesInputText[] = hasText
    ? [{ type: "input_text", text: sanitizeSurrogates(textResult) }]
    : [];
  return [...textItems, ...toolResultImages(message)];
}

function convertToolResultMessage(
  message: MessageOfRole<"toolResult">,
  conversion: MessageConversion,
): ResponsesInputItem[] {
  const [callId = ""] = message.toolCallId.split("|");
  const isCustomTool = conversion.options?.grammarToolInputProperties?.has(message.toolName);
  return [
    {
      type: isCustomTool ? "custom_tool_call_output" : "function_call_output",
      call_id: callId,
      output: toolResultOutput(message, conversion.model),
    },
  ];
}

const messageConverters: MessageConverters = {
  system: convertSystemMessage,
  user: (message) => convertUserMessage(message),
  assistant: (message, position, conversion) =>
    replayAssistantMessage(message, position.index, conversion.model, conversion.options),
  toolResult: (message, _position, conversion) => convertToolResultMessage(message, conversion),
};

function convertMessage<Role extends Message["role"]>(
  role: Role,
  message: MessageOfRole<Role>,
  position: MessagePosition,
  conversion: MessageConversion,
): ResponsesInputItem[] {
  const converter = messageConverters[role];
  return converter(message, position, conversion);
}

export function convertResponsesMessages<TApi extends Api>(
  model: Model<TApi>,
  context: TranscriptContext,
  allowedToolCallProviders: ReadonlySet<string>,
  options?: ConvertResponsesMessagesOptions,
): ResponsesInputItem[] {
  const normalizedContext = resolveTranscript(context, options?.supportsMidConvoSystemMessages);
  const messages = normalizeResponsesMessageHistory(
    normalizedContext.messages,
    model,
    createToolCallIdNormalizer(model, allowedToolCallProviders),
  );
  const conversion: MessageConversion = {
    model,
    options,
    instructionRole: model.reasoning ? "developer" : "system",
    includeSystemPrompt: options?.includeSystemPrompt ?? true,
  };
  const leadingSystemHandled = options?.leadingSystemHandled ?? true;
  const items = messages.flatMap((message, index) => {
    const isLeadingSystem = leadingSystemHandled && index === 0 && message.role === "system";
    return convertMessage(message.role, message, { index, isLeadingSystem }, conversion);
  });
  return normalizeResponsesToolHistory(items);
}

export { convertResponsesTools } from "./tool-conversion.ts";
export { processResponsesStream } from "./stream.ts";
