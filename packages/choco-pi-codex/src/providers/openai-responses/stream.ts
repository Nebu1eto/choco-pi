import type { BoundaryValue } from "@choco-pi/code-mode/runtime-values";
import {
  calculateCost,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
} from "@earendil-works/pi-ai";
import { compile } from "@earendil-works/pi-schema";
import type { OpenAIResponsesStreamOptions } from "./shared.ts";
import {
  handleErrorEvent,
  handleResponseCreated,
  handleResponseFailed,
  handleResponseFinished,
} from "./stream-completion.ts";
import {
  handleContentPartAdded,
  handleCustomToolInputDelta,
  handleCustomToolInputDone,
  handleFunctionCallArgumentsDelta,
  handleFunctionCallArgumentsDone,
  handleMessagePartDelta,
  handleReasoningSummaryPart,
  handleReasoningSummaryTextDelta,
} from "./stream-deltas.ts";
import {
  parseResponsesStreamEvent,
  type ByType,
  type ResponsesStreamEvent,
} from "./stream-event-schema.ts";
import { handleOutputItemAdded, handleOutputItemDone } from "./stream-items.ts";
import {
  incompleteToolCallIndexes,
  type ResponsesStreamContext,
  type StreamingJson,
} from "./stream-state.ts";

type StreamEvents = ByType<ResponsesStreamEvent>;
type StreamEventHandlers = {
  [Type in keyof StreamEvents]: (
    event: StreamEvents[Type],
    context: ResponsesStreamContext,
  ) => void;
};
type PartialJsonParser = (value: string) => StreamingJson | undefined;

const streamingJsonValidator = compile({
  anyOf: [
    { type: "object" },
    { type: "array" },
    { type: "string" },
    { type: "number" },
    { type: "boolean" },
    { type: "null" },
  ],
});

function isStreamingJson<Value>(value: Value): value is Value & StreamingJson {
  return streamingJsonValidator.check(value);
}

function parseStreamingJson(partialJson: string, partialParse: PartialJsonParser): StreamingJson {
  if (!partialJson || partialJson.trim() === "") return {};
  try {
    const parsed: unknown = JSON.parse(partialJson);
    return isStreamingJson(parsed) ? parsed : {};
  } catch {
    try {
      return partialParse(partialJson) ?? {};
    } catch {
      return {};
    }
  }
}

async function loadArgumentsParser(): Promise<(json: string) => StreamingJson> {
  const { parse } = await import("partial-json");
  const partialParse: PartialJsonParser = (value) => {
    const parsed: unknown = parse(value);
    return parsed !== null && isStreamingJson(parsed) ? parsed : undefined;
  };
  return (json) => parseStreamingJson(json, partialParse);
}

const streamEventHandlers: StreamEventHandlers = {
  "response.custom_tool_call_input.delta": handleCustomToolInputDelta,
  "response.custom_tool_call_input.done": handleCustomToolInputDone,
  "response.created": handleResponseCreated,
  "response.output_item.added": handleOutputItemAdded,
  "response.output_item.done": handleOutputItemDone,
  "response.reasoning_summary_part.added": handleReasoningSummaryPart,
  "response.reasoning_summary_text.delta": handleReasoningSummaryTextDelta,
  "response.reasoning_summary_part.done": handleReasoningSummaryPart,
  "response.content_part.added": handleContentPartAdded,
  "response.output_text.delta": handleMessagePartDelta,
  "response.refusal.delta": handleMessagePartDelta,
  "response.function_call_arguments.delta": handleFunctionCallArgumentsDelta,
  "response.function_call_arguments.done": handleFunctionCallArgumentsDone,
  "response.completed": handleResponseFinished,
  "response.incomplete": handleResponseFinished,
  "response.failed": handleResponseFailed,
  error: handleErrorEvent,
};

function handleStreamEvent<Type extends keyof StreamEvents>(
  type: Type,
  event: StreamEvents[Type],
  context: ResponsesStreamContext,
): void {
  const handler = streamEventHandlers[type];
  handler(event, context);
}

async function* removingIncompleteToolCalls(
  events: AsyncIterable<BoundaryValue>,
  context: ResponsesStreamContext,
): AsyncGenerator<BoundaryValue> {
  try {
    yield* events;
  } finally {
    for (const index of incompleteToolCallIndexes(context)) context.output.content.splice(index, 1);
  }
}

export async function processResponsesStream<TApi extends Api>(
  events: AsyncIterable<BoundaryValue>,
  output: AssistantMessage,
  stream: AssistantMessageEventStream,
  model: Model<TApi>,
  options?: OpenAIResponsesStreamOptions,
): Promise<void> {
  const context: ResponsesStreamContext = {
    output,
    stream,
    options,
    outputStates: new Map(),
    parseArguments: await loadArgumentsParser(),
    calculateCost: (usage) => {
      calculateCost(model, usage);
    },
  };
  for await (const value of removingIncompleteToolCalls(events, context)) {
    const event = parseResponsesStreamEvent(value);
    if (event) handleStreamEvent(event.type, event, context);
  }
}
