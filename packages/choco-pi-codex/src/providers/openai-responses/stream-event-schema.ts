import type { BoundaryValue } from "@choco-pi/code-mode/runtime-values";
import {
  arr,
  compile,
  lit,
  nullable,
  num,
  obj,
  opt,
  str,
  union,
  unknown,
  type Static,
} from "@earendil-works/pi-schema";

const OPEN = { open: true } as const;

const outputIndex = opt(num());

const outputItem = obj({ type: opt(unknown()) }, OPEN);
const messagePart = union([
  obj({ type: lit("output_text"), text: str() }, OPEN),
  obj({ type: lit("refusal"), refusal: str() }, OPEN),
]);
const summaryPart = obj({ text: str() }, OPEN);
const customToolCallItem = obj(
  {
    type: lit("custom_tool_call"),
    call_id: str(),
    name: str(),
    id: opt(str()),
    input: opt(nullable(str())),
    namespace: opt(unknown()),
  },
  OPEN,
);
const functionCallItem = obj(
  {
    type: lit("function_call"),
    call_id: str(),
    name: str(),
    id: opt(str()),
    arguments: opt(nullable(str())),
    namespace: opt(unknown()),
  },
  OPEN,
);

const responsesStreamEventSchema = union([
  obj(
    { type: lit("response.custom_tool_call_input.delta"), output_index: outputIndex, delta: str() },
    OPEN,
  ),
  obj(
    { type: lit("response.custom_tool_call_input.done"), output_index: outputIndex, input: str() },
    OPEN,
  ),
  obj({ type: lit("response.created"), response: obj({ id: str() }, OPEN) }, OPEN),
  obj(
    { type: lit("response.output_item.added"), output_index: outputIndex, item: outputItem },
    OPEN,
  ),
  obj(
    { type: lit("response.output_item.done"), output_index: outputIndex, item: outputItem },
    OPEN,
  ),
  obj(
    {
      type: lit("response.reasoning_summary_part.added"),
      output_index: outputIndex,
      summary_index: num(),
      part: summaryPart,
    },
    OPEN,
  ),
  obj(
    {
      type: lit("response.reasoning_summary_text.delta"),
      output_index: outputIndex,
      summary_index: num(),
      delta: str(),
    },
    OPEN,
  ),
  obj(
    {
      type: lit("response.reasoning_summary_part.done"),
      output_index: outputIndex,
      summary_index: num(),
      part: summaryPart,
    },
    OPEN,
  ),
  obj(
    {
      type: lit("response.content_part.added"),
      output_index: outputIndex,
      content_index: num(),
      part: messagePart,
    },
    OPEN,
  ),
  obj(
    {
      type: lit("response.output_text.delta"),
      output_index: outputIndex,
      content_index: num(),
      delta: str(),
    },
    OPEN,
  ),
  obj(
    {
      type: lit("response.refusal.delta"),
      output_index: outputIndex,
      content_index: num(),
      delta: str(),
    },
    OPEN,
  ),
  obj(
    {
      type: lit("response.function_call_arguments.delta"),
      output_index: outputIndex,
      delta: str(),
    },
    OPEN,
  ),
  obj(
    {
      type: lit("response.function_call_arguments.done"),
      output_index: outputIndex,
      arguments: str(),
    },
    OPEN,
  ),
  obj({ type: lit("response.completed"), response: opt(unknown()) }, OPEN),
  obj({ type: lit("response.incomplete"), response: opt(unknown()) }, OPEN),
  obj({ type: lit("response.failed"), response: opt(unknown()) }, OPEN),
  obj({ type: lit("error"), code: opt(unknown()), message: opt(unknown()) }, OPEN),
]);

const startedOutputItemSchema = union([
  customToolCallItem,
  functionCallItem,
  obj({ type: lit("reasoning") }, OPEN),
  obj({ type: lit("message") }, OPEN),
]);

const completedOutputItemSchema = union([
  customToolCallItem,
  functionCallItem,
  obj(
    { type: lit("reasoning"), summary: opt(nullable(arr(obj({ text: opt(str()) }, OPEN)))) },
    OPEN,
  ),
  obj(
    {
      type: lit("message"),
      id: str(),
      phase: opt(nullable(str())),
      content: arr(obj({ type: str(), text: opt(str()), refusal: opt(str()) }, OPEN)),
    },
    OPEN,
  ),
  obj({ type: lit("image_generation_call") }, OPEN),
  obj({ type: lit("web_search_call") }, OPEN),
]);

export type ResponsesStreamEvent = Static<typeof responsesStreamEventSchema>;
export type StartedOutputItem = Static<typeof startedOutputItemSchema>;
export type CompletedOutputItem = Static<typeof completedOutputItemSchema>;
export type ByType<Union extends { type: string }> = {
  [Member in Union as Member["type"]]: Member;
};

const responsesStreamEventValidator = compile(responsesStreamEventSchema);
const startedOutputItemValidator = compile(startedOutputItemSchema);
const completedOutputItemValidator = compile(completedOutputItemSchema);

export function parseResponsesStreamEvent(value: BoundaryValue): ResponsesStreamEvent | undefined {
  return responsesStreamEventValidator.check(value) ? value : undefined;
}

export function parseStartedOutputItem(item: BoundaryValue): StartedOutputItem | undefined {
  return startedOutputItemValidator.check(item) ? item : undefined;
}

export function parseCompletedOutputItem(item: BoundaryValue): CompletedOutputItem | undefined {
  return completedOutputItemValidator.check(item) ? item : undefined;
}
