import type { ByType, ResponsesStreamEvent } from "./stream-event-schema.ts";
import {
  appendCustomToolInput,
  outputStateOfKind,
  pushAppendedDelta,
  pushToolCallDelta,
  type MessagePart,
  type ResponsesStreamContext,
} from "./stream-state.ts";

type StreamEvents = ByType<ResponsesStreamEvent>;

function renderReasoningSummary(summaryParts: Map<number, { text: string }>): string {
  return Array.from(summaryParts.entries())
    .sort(([left], [right]) => left - right)
    .map(([, part]) => part.text)
    .join("\n\n");
}

function renderMessageText(parts: Map<number, MessagePart>): string {
  return Array.from(parts.entries())
    .sort(([left], [right]) => left - right)
    .map(([, part]) => part.text)
    .join("");
}

export function handleCustomToolInputDelta(
  event: StreamEvents["response.custom_tool_call_input.delta"],
  context: ResponsesStreamContext,
): void {
  const state = outputStateOfKind(context, event.output_index, "custom_tool_call");
  if (!state) return;
  const delta = appendCustomToolInput(state, state.input + event.delta, false);
  pushToolCallDelta(context, state.blockIndex, delta);
}

export function handleCustomToolInputDone(
  event: StreamEvents["response.custom_tool_call_input.done"],
  context: ResponsesStreamContext,
): void {
  const state = outputStateOfKind(context, event.output_index, "custom_tool_call");
  if (!state) return;
  pushToolCallDelta(context, state.blockIndex, appendCustomToolInput(state, event.input, true));
}

export function handleReasoningSummaryPart(
  event:
    | StreamEvents["response.reasoning_summary_part.added"]
    | StreamEvents["response.reasoning_summary_part.done"],
  context: ResponsesStreamContext,
): void {
  const state = outputStateOfKind(context, event.output_index, "reasoning");
  if (!state) return;
  state.summaryParts.set(event.summary_index, { text: event.part.text });
  if (event.type === "response.reasoning_summary_part.done") {
    state.block.thinking = renderReasoningSummary(state.summaryParts);
  }
}

export function handleReasoningSummaryTextDelta(
  event: StreamEvents["response.reasoning_summary_text.delta"],
  context: ResponsesStreamContext,
): void {
  const state = outputStateOfKind(context, event.output_index, "reasoning");
  if (!state) return;
  const summaryPart = state.summaryParts.get(event.summary_index) ?? { text: "" };
  summaryPart.text += event.delta;
  state.summaryParts.set(event.summary_index, summaryPart);
  const previous = state.block.thinking;
  const next = renderReasoningSummary(state.summaryParts);
  state.block.thinking = next;
  pushAppendedDelta(context, "thinking_delta", state.blockIndex, { previous, next });
}

export function handleContentPartAdded(
  event: StreamEvents["response.content_part.added"],
  context: ResponsesStreamContext,
): void {
  const state = outputStateOfKind(context, event.output_index, "message");
  if (!state) return;
  const { part } = event;
  state.parts.set(event.content_index, {
    type: part.type,
    text: part.type === "output_text" ? part.text : part.refusal,
  });
}

export function handleMessagePartDelta(
  event: StreamEvents["response.output_text.delta"] | StreamEvents["response.refusal.delta"],
  context: ResponsesStreamContext,
): void {
  const state = outputStateOfKind(context, event.output_index, "message");
  if (!state) return;
  const partType = event.type === "response.output_text.delta" ? "output_text" : "refusal";
  const messagePart = state.parts.get(event.content_index) ?? { type: partType, text: "" };
  if (messagePart.type !== partType) return;
  messagePart.text += event.delta;
  state.parts.set(event.content_index, messagePart);
  const previous = state.block.text;
  const next = renderMessageText(state.parts);
  state.block.text = next;
  pushAppendedDelta(context, "text_delta", state.blockIndex, { previous, next });
}

export function handleFunctionCallArgumentsDelta(
  event: StreamEvents["response.function_call_arguments.delta"],
  context: ResponsesStreamContext,
): void {
  const state = outputStateOfKind(context, event.output_index, "function_call");
  if (!state) return;
  state.block.partialJson = (state.block.partialJson ?? "") + event.delta;
  state.block.arguments = context.parseArguments(state.block.partialJson);
  pushToolCallDelta(context, state.blockIndex, event.delta);
}

export function handleFunctionCallArgumentsDone(
  event: StreamEvents["response.function_call_arguments.done"],
  context: ResponsesStreamContext,
): void {
  const state = outputStateOfKind(context, event.output_index, "function_call");
  if (!state) return;
  const previous = state.block.partialJson ?? "";
  state.block.partialJson = event.arguments;
  state.block.arguments = context.parseArguments(state.block.partialJson);
  if (!event.arguments.startsWith(previous)) return;
  const delta = event.arguments.slice(previous.length);
  if (delta.length > 0) pushToolCallDelta(context, state.blockIndex, delta);
}
