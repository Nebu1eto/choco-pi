import { isString } from "@choco-pi/code-mode/value-guards";
import type { ProviderOutputItem } from "../openai-codex/types.ts";
import { sanitizeImageGenerationCallItem, sanitizeWebSearchCallItem } from "./native-items.ts";
import { encodeTextSignatureV1 } from "./signatures.ts";
import {
  parseCompletedOutputItem,
  parseStartedOutputItem,
  type ByType,
  type CompletedOutputItem,
  type ResponsesStreamEvent,
  type StartedOutputItem,
} from "./stream-event-schema.ts";
import {
  appendBlock,
  appendCustomToolInput,
  appendNativeBlock,
  outputStateOfKind,
  pushToolCallDelta,
  startMessageBlock,
  startReasoningBlock,
  type CustomToolCallState,
  type OutputIndex,
  type ResponsesStreamContext,
  type ToolCallBlock,
} from "./stream-state.ts";

type StreamEvents = ByType<ResponsesStreamEvent>;
type StartedItems = ByType<StartedOutputItem>;
type CompletedItems = ByType<CompletedOutputItem>;
type CustomToolCallItem = CompletedItems["custom_tool_call"];
type FunctionCallItem = CompletedItems["function_call"];

type ItemHandlers<Items> = {
  [Type in keyof Items]: (
    item: Items[Type],
    outputIndex: OutputIndex,
    context: ResponsesStreamContext,
  ) => void;
};
type StartedItemHandlers = ItemHandlers<StartedItems>;
type CompletedItemHandlers = ItemHandlers<CompletedItems>;

interface CompletedFunctionCall {
  toolCall: ToolCallBlock;
  contentIndex: number;
}

function namespaceOf(item: { namespace?: unknown }): string | undefined {
  return isString(item.namespace) ? item.namespace : undefined;
}

function grammarInputProperty(context: ResponsesStreamContext, toolName: string): string {
  return context.options?.grammarToolInputProperties?.get(toolName) ?? "input";
}

function customToolCallBlock(
  item: CustomToolCallItem,
  property: string,
  input: string,
): ToolCallBlock {
  return {
    type: "toolCall",
    id: `${item.call_id}|${item.id ?? ""}`,
    name: item.name,
    arguments: { [property]: input },
  };
}

function pushToolCallStart(context: ResponsesStreamContext, contentIndex: number): void {
  context.stream.push({ type: "toolcall_start", contentIndex, partial: context.output });
}

function pushToolCallEnd(
  context: ResponsesStreamContext,
  contentIndex: number,
  toolCall: ToolCallBlock,
): void {
  context.stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: context.output });
}

function startCustomToolCall(
  item: CustomToolCallItem,
  outputIndex: OutputIndex,
  context: ResponsesStreamContext,
): void {
  const input = item.input ?? "";
  const property = grammarInputProperty(context, item.name);
  const block = customToolCallBlock(item, property, input);
  const namespace = namespaceOf(item);
  if (namespace !== undefined) block.namespace = namespace;
  const state: CustomToolCallState = {
    kind: "custom_tool_call",
    blockIndex: appendBlock(context, block),
    block,
    input,
    property,
    jsonBuffer: { input: "", started: false, closed: false },
  };
  context.outputStates.set(outputIndex, state);
  pushToolCallStart(context, state.blockIndex);
}

function startFunctionCall(
  item: FunctionCallItem,
  outputIndex: OutputIndex,
  context: ResponsesStreamContext,
): void {
  const namespace = namespaceOf(item);
  const block: ToolCallBlock = {
    type: "toolCall",
    id: `${item.call_id}|${item.id}`,
    name: item.name,
    arguments: {},
    partialJson: item.arguments ?? "",
  };
  if (namespace !== undefined) block.namespace = namespace;
  const blockIndex = appendBlock(context, block);
  context.outputStates.set(outputIndex, { kind: "function_call", blockIndex, block });
  pushToolCallStart(context, blockIndex);
}

const startedItemHandlers: StartedItemHandlers = {
  custom_tool_call: startCustomToolCall,
  function_call: startFunctionCall,
  reasoning: (_item, outputIndex, context) => {
    startReasoningBlock(context, outputIndex);
  },
  message: (_item, outputIndex, context) => {
    startMessageBlock(context, outputIndex);
  },
};

function startOutputItem<Type extends keyof StartedItems>(
  type: Type,
  item: StartedItems[Type],
  outputIndex: OutputIndex,
  context: ResponsesStreamContext,
): void {
  const handler = startedItemHandlers[type];
  handler(item, outputIndex, context);
}

export function handleOutputItemAdded(
  event: StreamEvents["response.output_item.added"],
  context: ResponsesStreamContext,
): void {
  const item = parseStartedOutputItem(event.item);
  if (item) startOutputItem(item.type, item, event.output_index, context);
}

function completedCustomToolInput(
  item: CustomToolCallItem,
  state: CustomToolCallState | undefined,
): string {
  return item.input ?? state?.input ?? "";
}

function finishStreamedCustomToolCall(
  item: CustomToolCallItem,
  state: CustomToolCallState,
  context: ResponsesStreamContext,
): void {
  const input = completedCustomToolInput(item, state);
  pushToolCallDelta(context, state.blockIndex, appendCustomToolInput(state, input, true));
  const toolCall: ToolCallBlock = { ...state.block, arguments: { [state.property]: input } };
  const namespace = namespaceOf(item);
  if (namespace !== undefined) toolCall.namespace = namespace;
  context.output.content[state.blockIndex] = toolCall;
  pushToolCallEnd(context, state.blockIndex, toolCall);
}

function appendCompletedCustomToolCall(
  item: CustomToolCallItem,
  context: ResponsesStreamContext,
): void {
  const property = grammarInputProperty(context, item.name);
  const toolCall = customToolCallBlock(item, property, completedCustomToolInput(item, undefined));
  const namespace = namespaceOf(item);
  if (namespace !== undefined) toolCall.namespace = namespace;
  const blockIndex = appendBlock(context, toolCall);
  pushToolCallStart(context, blockIndex);
  pushToolCallEnd(context, blockIndex, toolCall);
}

function completeCustomToolCall(
  item: CustomToolCallItem,
  outputIndex: OutputIndex,
  context: ResponsesStreamContext,
): void {
  const state = outputStateOfKind(context, outputIndex, "custom_tool_call");
  if (state) finishStreamedCustomToolCall(item, state, context);
  else appendCompletedCustomToolCall(item, context);
  context.outputStates.delete(outputIndex);
}

function completeReasoning(
  item: CompletedItems["reasoning"],
  outputIndex: OutputIndex,
  context: ResponsesStreamContext,
): void {
  const state =
    outputStateOfKind(context, outputIndex, "reasoning") ??
    startReasoningBlock(context, outputIndex);
  state.block.thinking = item.summary?.map((summary) => summary.text).join("\n\n") ?? "";
  state.block.thinkingSignature = JSON.stringify(item);
  context.stream.push({
    type: "thinking_end",
    contentIndex: state.blockIndex,
    content: state.block.thinking,
    partial: context.output,
  });
  context.outputStates.delete(outputIndex);
}

function completeMessage(
  item: CompletedItems["message"],
  outputIndex: OutputIndex,
  context: ResponsesStreamContext,
): void {
  const state =
    outputStateOfKind(context, outputIndex, "message") ?? startMessageBlock(context, outputIndex);
  state.block.text = item.content
    .map((content) => (content.type === "output_text" ? content.text : content.refusal))
    .join("");
  state.block.textSignature = encodeTextSignatureV1(item.id, item.phase ?? undefined);
  context.stream.push({
    type: "text_end",
    contentIndex: state.blockIndex,
    content: state.block.text,
    partial: context.output,
  });
  context.outputStates.delete(outputIndex);
}

function completedFunctionCallBlock(
  item: FunctionCallItem,
  outputIndex: OutputIndex,
  context: ResponsesStreamContext,
): CompletedFunctionCall {
  const state = outputStateOfKind(context, outputIndex, "function_call");
  const namespace = namespaceOf(item);
  const args = state?.block.partialJson
    ? context.parseArguments(state.block.partialJson)
    : context.parseArguments(item.arguments ?? "{}");
  if (state) {
    state.block.arguments = args;
    if (namespace !== undefined) state.block.namespace = namespace;
    delete state.block.partialJson;
    return { toolCall: state.block, contentIndex: state.blockIndex };
  }
  const toolCall: ToolCallBlock = {
    type: "toolCall",
    id: `${item.call_id}|${item.id}`,
    name: item.name,
    arguments: args,
  };
  if (namespace !== undefined) toolCall.namespace = namespace;
  const contentIndex = appendBlock(context, toolCall);
  pushToolCallStart(context, contentIndex);
  return { toolCall, contentIndex };
}

function completeFunctionCall(
  item: FunctionCallItem,
  outputIndex: OutputIndex,
  context: ResponsesStreamContext,
): void {
  const { toolCall, contentIndex } = completedFunctionCallBlock(item, outputIndex, context);
  pushToolCallEnd(context, contentIndex, toolCall);
  context.outputStates.delete(outputIndex);
}

const completedItemHandlers: CompletedItemHandlers = {
  custom_tool_call: completeCustomToolCall,
  function_call: completeFunctionCall,
  reasoning: completeReasoning,
  message: completeMessage,
  image_generation_call: (item, outputIndex, context) => {
    const imageGenerationCall = sanitizeImageGenerationCallItem(item);
    if (imageGenerationCall) {
      appendNativeBlock(context, { type: "image_generation_call", item: imageGenerationCall });
    }
    context.outputStates.delete(outputIndex);
  },
  web_search_call: (item, outputIndex, context) => {
    const webSearchCall = sanitizeWebSearchCallItem(item);
    if (webSearchCall) appendNativeBlock(context, { type: "web_search_call", item: webSearchCall });
    context.outputStates.delete(outputIndex);
  },
};

function completeOutputItem<Type extends keyof CompletedItems>(
  type: Type,
  item: CompletedItems[Type],
  outputIndex: OutputIndex,
  context: ResponsesStreamContext,
): void {
  const handler = completedItemHandlers[type];
  handler(item, outputIndex, context);
}

function reportedOutputItem(
  item: CompletedOutputItem | undefined,
  rawItem: StreamEvents["response.output_item.done"]["item"],
  outputIndex: OutputIndex,
  context: ResponsesStreamContext,
): ProviderOutputItem {
  if (item?.type !== "custom_tool_call") return rawItem;
  const state = outputStateOfKind(context, outputIndex, "custom_tool_call");
  return { ...item, input: completedCustomToolInput(item, state) };
}

export function handleOutputItemDone(
  event: StreamEvents["response.output_item.done"],
  context: ResponsesStreamContext,
): void {
  const item = parseCompletedOutputItem(event.item);
  context.options?.onOutputItemDone?.(
    reportedOutputItem(item, event.item, event.output_index, context),
  );
  if (item) completeOutputItem(item.type, item, event.output_index, context);
}
