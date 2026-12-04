import type { AssistantMessage, AssistantMessageEventStream, Usage } from "@earendil-works/pi-ai";
import {
  appendGrammarToolInputJsonDelta,
  type GrammarToolInputJsonBuffer,
} from "../constrained-sampling.ts";
import { appendNativeAssistantBlock, type NativeAssistantBlock } from "./native-items.ts";
import type { OpenAIResponsesStreamOptions } from "./shared.ts";

type AssistantBlock = AssistantMessage["content"][number];
export type ThinkingBlock = Extract<AssistantBlock, { type: "thinking" }>;
export type TextBlock = Extract<AssistantBlock, { type: "text" }>;
export type ToolCallBlock = Extract<AssistantBlock, { type: "toolCall" }> & {
  partialJson?: string | undefined;
};
export type StreamingJson = Record<string, never>;
export type OutputIndex = number | undefined;

export interface MessagePart {
  type: "output_text" | "refusal";
  text: string;
}

export interface ReasoningState {
  kind: "reasoning";
  blockIndex: number;
  block: ThinkingBlock;
  summaryParts: Map<number, { text: string }>;
}

export interface MessageState {
  kind: "message";
  blockIndex: number;
  block: TextBlock;
  parts: Map<number, MessagePart>;
}

export interface FunctionCallState {
  kind: "function_call";
  blockIndex: number;
  block: ToolCallBlock;
}

export interface CustomToolCallState {
  kind: "custom_tool_call";
  blockIndex: number;
  block: ToolCallBlock;
  input: string;
  property: string;
  jsonBuffer: GrammarToolInputJsonBuffer;
}

type OutputState = ReasoningState | MessageState | FunctionCallState | CustomToolCallState;

export interface ResponsesStreamContext {
  output: AssistantMessage;
  stream: AssistantMessageEventStream;
  options: OpenAIResponsesStreamOptions | undefined;
  outputStates: Map<OutputIndex, OutputState>;
  parseArguments: (json: string) => StreamingJson;
  calculateCost: (usage: Usage) => void;
}

function isStateOfKind<Kind extends OutputState["kind"]>(
  state: OutputState | undefined,
  kind: Kind,
): state is Extract<OutputState, { kind: Kind }> {
  return state?.kind === kind;
}

export function outputStateOfKind<Kind extends OutputState["kind"]>(
  context: ResponsesStreamContext,
  outputIndex: OutputIndex,
  kind: Kind,
): Extract<OutputState, { kind: Kind }> | undefined {
  const state = context.outputStates.get(outputIndex);
  return isStateOfKind(state, kind) ? state : undefined;
}

export function incompleteToolCallIndexes(context: ResponsesStreamContext): number[] {
  return [...context.outputStates.values()]
    .filter((state) => state.kind === "function_call" || state.kind === "custom_tool_call")
    .map((state) => state.blockIndex)
    .sort((left, right) => right - left);
}

export function appendBlock(context: ResponsesStreamContext, block: AssistantBlock): number {
  context.output.content.push(block);
  return context.output.content.length - 1;
}

export function appendNativeBlock(
  context: ResponsesStreamContext,
  block: NativeAssistantBlock,
): void {
  appendNativeAssistantBlock(context.output, block);
}

export function pushToolCallDelta(
  context: ResponsesStreamContext,
  contentIndex: number,
  delta: string | undefined,
): void {
  if (delta === undefined) return;
  context.stream.push({ type: "toolcall_delta", contentIndex, delta, partial: context.output });
}

export function pushAppendedDelta(
  context: ResponsesStreamContext,
  eventType: "thinking_delta" | "text_delta",
  contentIndex: number,
  change: { previous: string; next: string },
): void {
  if (!change.next.startsWith(change.previous)) return;
  const delta = change.next.slice(change.previous.length);
  if (delta.length === 0) return;
  context.stream.push({ type: eventType, contentIndex, delta, partial: context.output });
}

export function appendCustomToolInput(
  state: CustomToolCallState,
  nextInput: string,
  close: boolean,
): string | undefined {
  const delta = appendGrammarToolInputJsonDelta(state.jsonBuffer, state.property, nextInput, close);
  state.input = nextInput;
  state.block.arguments = { [state.property]: nextInput };
  return delta;
}

export function startReasoningBlock(
  context: ResponsesStreamContext,
  outputIndex: OutputIndex,
): ReasoningState {
  const block: ThinkingBlock = { type: "thinking", thinking: "" };
  const state: ReasoningState = {
    kind: "reasoning",
    blockIndex: appendBlock(context, block),
    block,
    summaryParts: new Map(),
  };
  context.outputStates.set(outputIndex, state);
  context.stream.push({
    type: "thinking_start",
    contentIndex: state.blockIndex,
    partial: context.output,
  });
  return state;
}

export function startMessageBlock(
  context: ResponsesStreamContext,
  outputIndex: OutputIndex,
): MessageState {
  const block: TextBlock = { type: "text", text: "" };
  const state: MessageState = {
    kind: "message",
    blockIndex: appendBlock(context, block),
    block,
    parts: new Map(),
  };
  context.outputStates.set(outputIndex, state);
  context.stream.push({
    type: "text_start",
    contentIndex: state.blockIndex,
    partial: context.output,
  });
  return state;
}
