import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Model,
} from "@earendil-works/pi-ai";
import {
  processCodexResponsesStream,
  processMappedCodexResponsesStream,
} from "../src/providers/openai-codex/stream-events.ts";
import {
  createInitialAssistantMessage,
  type CodexStreamEvent,
  type OpenAICodexStreamOptions,
  type ProviderOutputItem,
} from "../src/providers/openai-codex/types.ts";

type StreamPath = "codex" | "mapped";

interface StreamScenario {
  path: StreamPath;
  events: CodexStreamEvent[];
  options?: OpenAICodexStreamOptions;
}

function recordingStream() {
  const stream = createAssistantMessageEventStream();
  const recorded: string[] = [];
  const push = stream.push.bind(stream);
  stream.push = (event) => {
    recorded.push(JSON.stringify(event));
    push(event);
  };
  return { stream, recorded };
}

const MODEL: Model<"openai-codex-responses"> = {
  id: "gpt-5.5",
  name: "gpt-5.5",
  api: "openai-codex-responses",
  provider: "openai-codex",
  baseUrl: "https://chatgpt.com/backend-api",
  reasoning: true,
  input: ["text"],
  cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0.25 },
  contextWindow: 200_000,
  maxTokens: 100_000,
};
const GRAMMAR_PROPERTIES = new Map([["apply_patch", "patch"]]);

const COMPLETED_USAGE = {
  input_tokens: 1000,
  output_tokens: 200,
  total_tokens: 1200,
  input_tokens_details: { cached_tokens: 300, cache_write_tokens: 100 },
  output_tokens_details: { reasoning_tokens: 50 },
};

const REASONING_EVENTS: CodexStreamEvent[] = [
  { type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_1" } },
  {
    type: "response.reasoning_summary_part.added",
    output_index: 0,
    summary_index: 0,
    part: { type: "summary_text", text: "" },
  },
  {
    type: "response.reasoning_summary_text.delta",
    output_index: 0,
    summary_index: 0,
    delta: "Plan",
  },
  {
    type: "response.reasoning_summary_text.delta",
    output_index: 0,
    summary_index: 0,
    delta: " it.",
  },
  {
    type: "response.reasoning_summary_part.done",
    output_index: 0,
    summary_index: 0,
    part: { type: "summary_text", text: "Plan it." },
  },
  {
    type: "response.reasoning_summary_text.delta",
    output_index: 0,
    summary_index: 1,
    delta: "Then act.",
  },
  {
    type: "response.output_item.done",
    output_index: 0,
    item: {
      type: "reasoning",
      id: "rs_1",
      summary: [
        { type: "summary_text", text: "Plan it." },
        { type: "summary_text", text: "Then act." },
      ],
      encrypted_content: "enc",
    },
  },
];

const MESSAGE_EVENTS: CodexStreamEvent[] = [
  { type: "response.output_item.added", output_index: 1, item: { type: "message", id: "msg_1" } },
  {
    type: "response.content_part.added",
    output_index: 1,
    content_index: 0,
    part: { type: "output_text", text: "" },
  },
  { type: "response.output_text.delta", output_index: 1, content_index: 0, delta: "Hello" },
  { type: "response.output_text.delta", output_index: 1, content_index: 0, delta: " world" },
  {
    type: "response.content_part.added",
    output_index: 1,
    content_index: 1,
    part: { type: "refusal", refusal: "" },
  },
  { type: "response.refusal.delta", output_index: 1, content_index: 1, delta: " No." },
  { type: "response.output_text.delta", output_index: 1, content_index: 1, delta: "ignored" },
  { type: "response.refusal.delta", output_index: 1, content_index: 0, delta: "ignored" },
  {
    type: "response.output_item.done",
    output_index: 1,
    item: {
      type: "message",
      id: "msg_1",
      phase: "final_answer",
      status: "completed",
      content: [
        { type: "output_text", text: "Hello world", annotations: [] },
        { type: "refusal", refusal: " No." },
      ],
    },
  },
];

const FUNCTION_CALL_EVENTS: CodexStreamEvent[] = [
  {
    type: "response.output_item.added",
    output_index: 2,
    item: {
      type: "function_call",
      id: "fc_1",
      call_id: "call_1",
      name: "read",
      arguments: "",
      namespace: "files",
    },
  },
  { type: "response.function_call_arguments.delta", output_index: 2, delta: '{"path":' },
  { type: "response.function_call_arguments.delta", output_index: 2, delta: '"a.ts"' },
  { type: "response.function_call_arguments.done", output_index: 2, arguments: '{"path":"a.ts"}' },
  {
    type: "response.output_item.done",
    output_index: 2,
    item: {
      type: "function_call",
      id: "fc_1",
      call_id: "call_1",
      name: "read",
      arguments: '{"path":"a.ts"}',
      namespace: "files",
    },
  },
];

const CUSTOM_TOOL_EVENTS: CodexStreamEvent[] = [
  {
    type: "response.output_item.added",
    output_index: 3,
    item: {
      type: "custom_tool_call",
      id: "ctc_1",
      call_id: "call_2",
      name: "apply_patch",
      input: "",
    },
  },
  { type: "response.custom_tool_call_input.delta", output_index: 3, delta: "*** Begin" },
  { type: "response.custom_tool_call_input.delta", output_index: 3, delta: ' "Patch"' },
  { type: "response.custom_tool_call_input.done", output_index: 3, input: '*** Begin "Patch"' },
  {
    type: "response.output_item.done",
    output_index: 3,
    item: {
      type: "custom_tool_call",
      id: "ctc_1",
      call_id: "call_2",
      name: "apply_patch",
      input: '*** Begin "Patch"',
      namespace: "patch",
    },
  },
];

const NATIVE_ITEM_EVENTS: CodexStreamEvent[] = [
  {
    type: "response.output_item.done",
    output_index: 4,
    item: {
      type: "image_generation_call",
      id: "ig_1",
      status: "completed",
      result: "aW1hZ2U=",
      revised_prompt: "A fox.",
    },
  },
  {
    type: "response.output_item.done",
    output_index: 5,
    item: { type: "image_generation_call", id: "", status: "completed", result: null },
  },
  {
    type: "response.output_item.done",
    output_index: 6,
    item: { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search" } },
  },
  {
    type: "response.output_item.done",
    output_index: 7,
    item: { type: "tool_search_call", id: "ts_1", call_id: "call_ts", arguments: { query: "x" } },
  },
  { type: "response.web_search_call.completed", output_index: 6, item_id: "ws_1" },
];

const ITEMS_WITHOUT_ADDITIONS: CodexStreamEvent[] = [
  { type: "response.created", response: { id: "resp_2", status: "in_progress" } },
  {
    type: "response.output_item.done",
    output_index: 0,
    item: { type: "reasoning", id: "rs_2", summary: [] },
  },
  {
    type: "response.output_item.done",
    output_index: 1,
    item: { type: "message", id: "msg_2", content: [{ type: "output_text", text: "Done." }] },
  },
  {
    type: "response.output_item.done",
    output_index: 2,
    item: { type: "function_call", id: "fc_2", call_id: "call_3", name: "read", arguments: "" },
  },
  {
    type: "response.output_item.done",
    output_index: 3,
    item: {
      type: "function_call",
      id: "fc_3",
      call_id: "call_4",
      name: "read",
      arguments: '{"path":',
    },
  },
  {
    type: "response.output_item.done",
    output_index: 4,
    item: { type: "custom_tool_call", call_id: "call_5", name: "apply_patch", input: "raw" },
  },
  {
    type: "response.output_item.done",
    output_index: 5,
    item: { type: "custom_tool_call", call_id: "call_6", name: "other_grammar" },
  },
  {
    type: "response.completed",
    response: { id: "resp_2", status: "completed", usage: { input_tokens: 10, output_tokens: 5 } },
  },
];

const OUT_OF_ORDER_MESSAGE: CodexStreamEvent[] = [
  { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_3" } },
  { type: "response.output_text.delta", output_index: 0, content_index: 1, delta: "B" },
  {
    type: "response.content_part.added",
    output_index: 0,
    content_index: 0,
    part: { type: "output_text", text: "A" },
  },
  { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "a" },
  { type: "response.output_text.delta", output_index: 0, content_index: 1, delta: "b" },
  {
    type: "response.content_part.added",
    output_index: 0,
    content_index: 2,
    part: { type: "reasoning_text", text: "skip" },
  },
  { type: "response.output_text.delta", output_index: 9, content_index: 0, delta: "orphan" },
  { type: "response.completed", response: { status: "completed" } },
];

const PARTIAL_ARGUMENTS: CodexStreamEvent[] = [
  {
    type: "response.output_item.added",
    output_index: 0,
    item: {
      type: "function_call",
      id: "fc_4",
      call_id: "call_7",
      name: "read",
      arguments: '{"a":1',
    },
  },
  { type: "response.function_call_arguments.delta", output_index: 0, delta: ',"b":[1,' },
  { type: "response.function_call_arguments.done", output_index: 0, arguments: '{"c":true}' },
  { type: "response.function_call_arguments.delta", output_index: 0, delta: "not json" },
  {
    type: "response.output_item.done",
    output_index: 0,
    item: { type: "function_call", id: "fc_4", call_id: "call_7", name: "read", arguments: "{}" },
  },
  { type: "response.completed", response: { status: "completed" } },
];

const DANGLING_TOOL_CALLS: CodexStreamEvent[] = [
  { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_4" } },
  {
    type: "response.output_item.added",
    output_index: 1,
    item: { type: "function_call", id: "fc_5", call_id: "call_8", name: "read", arguments: "" },
  },
  {
    type: "response.output_item.added",
    output_index: 2,
    item: { type: "custom_tool_call", id: "ctc_2", call_id: "call_9", name: "apply_patch" },
  },
  { type: "response.custom_tool_call_input.delta", output_index: 2, delta: "partial" },
  { type: "response.output_item.added", output_index: 3, item: { type: "reasoning", id: "rs_3" } },
];

function completed(type: string, response: CodexStreamEvent["response"]): CodexStreamEvent {
  return { type, response };
}

function failed(response: CodexStreamEvent["response"]): CodexStreamEvent {
  return { type: "response.failed", response };
}

export const streamScenarios = {
  "full Codex turn with every item kind": {
    path: "codex",
    options: { grammarToolInputProperties: GRAMMAR_PROPERTIES, serviceTier: "priority" },
    events: [
      { type: "response.created", response: { id: "resp_1", status: "in_progress" } },
      ...REASONING_EVENTS,
      ...MESSAGE_EVENTS,
      ...FUNCTION_CALL_EVENTS,
      ...CUSTOM_TOOL_EVENTS,
      ...NATIVE_ITEM_EVENTS,
      { type: "response.in_progress", response: { status: "in_progress" } },
      completed("response.done", {
        id: "resp_1",
        status: "completed",
        usage: COMPLETED_USAGE,
        service_tier: "default",
        end_turn: false,
      }),
      { type: "response.output_text.delta", output_index: 1, content_index: 0, delta: "late" },
    ],
  },
  "items completed without streamed additions": {
    path: "mapped",
    options: { grammarToolInputProperties: GRAMMAR_PROPERTIES },
    events: ITEMS_WITHOUT_ADDITIONS,
  },
  "out of order message parts": { path: "mapped", events: OUT_OF_ORDER_MESSAGE },
  "events without output indexes": {
    path: "codex",
    events: [
      { type: "response.output_item.added", item: { type: "message", id: "msg_5" } },
      { type: "response.output_text.delta", content_index: 0, delta: "Hi" },
      {
        type: "response.output_item.done",
        item: { type: "message", id: "msg_5", content: [{ type: "output_text", text: "Hi" }] },
      },
      { type: "response.output_item.done", item: { type: "compaction", encrypted_content: "c" } },
      { type: "response.completed", response: { status: "completed" } },
    ],
  },
  "partial function call arguments": { path: "mapped", events: PARTIAL_ARGUMENTS },
  "dangling tool calls on a closed mapped stream": {
    path: "mapped",
    options: { grammarToolInputProperties: GRAMMAR_PROPERTIES },
    events: DANGLING_TOOL_CALLS,
  },
  "dangling tool calls on a closed Codex stream": {
    path: "codex",
    options: { grammarToolInputProperties: GRAMMAR_PROPERTIES },
    events: DANGLING_TOOL_CALLS,
  },
  "non-monotonic custom tool input": {
    path: "mapped",
    events: [
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "custom_tool_call", call_id: "call_10", name: "apply_patch", input: "abc" },
      },
      { type: "response.custom_tool_call_input.delta", output_index: 0, delta: "abc" },
      { type: "response.custom_tool_call_input.done", output_index: 0, input: "xyz" },
    ],
  },
  "incomplete at max output tokens": {
    path: "codex",
    events: [
      completed("response.incomplete", {
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
        service_tier: "flex",
      }),
    ],
  },
  "incomplete for another reason": {
    path: "mapped",
    events: [
      completed("response.incomplete", {
        status: "incomplete",
        incomplete_details: { reason: "content_filter" },
      }),
    ],
  },
  "incomplete without a reason": {
    path: "mapped",
    events: [completed("response.completed", { status: "incomplete" })],
  },
  "completion without a response": { path: "codex", events: [{ type: "response.done" }] },
  "completion with an unknown Codex status": {
    path: "codex",
    events: [completed("response.completed", { status: "weird" })],
  },
  "completion with an unknown mapped status": {
    path: "mapped",
    events: [completed("response.completed", { status: "weird" })],
  },
  "cancelled completion": {
    path: "mapped",
    events: [completed("response.completed", { id: "resp_c", status: "cancelled" })],
  },
  "mapped error event with details": {
    path: "mapped",
    events: [{ type: "error", code: "bad_request", message: "Broken." }],
  },
  "mapped error event without details": { path: "mapped", events: [{ type: "error" }] },
  "mapped failure with an error": {
    path: "mapped",
    events: [failed({ status: "failed", error: { code: "server_error", message: "Boom." } })],
  },
  "mapped failure with an empty error": {
    path: "mapped",
    events: [failed({ status: "failed", error: { code: "", message: "" } })],
  },
  "mapped failure with incomplete details": {
    path: "mapped",
    events: [failed({ status: "failed", incomplete_details: { reason: "interrupted" } })],
  },
  "mapped failure without details": { path: "mapped", events: [failed({ status: "failed" })] },
  "Codex rate limit error": {
    path: "codex",
    events: [{ type: "error", code: "rate_limit_exceeded", message: "Try again in 2s." }],
  },
  "Codex failed response": {
    path: "codex",
    events: [failed({ status: "failed", error: { type: "server_is_overloaded", message: "" } })],
  },
} satisfies Record<string, StreamScenario>;

function streamProcessor(path: StreamPath) {
  return path === "codex" ? processCodexResponsesStream : processMappedCodexResponsesStream;
}

interface FailureSnapshot {
  name: string;
  message: string;
}

export async function runStreamScenario(scenario: StreamScenario): Promise<string> {
  const output: AssistantMessage = { ...createInitialAssistantMessage(MODEL), timestamp: 0 };
  const { stream, recorded } = recordingStream();
  const items: string[] = [];
  const options: OpenAICodexStreamOptions = {
    ...scenario.options,
    onOutputItemDone: (item: ProviderOutputItem) => items.push(JSON.stringify(item)),
  };
  let failure: FailureSnapshot | undefined;
  try {
    await streamProcessor(scenario.path)(
      ReadableStream.from(scenario.events),
      output,
      stream,
      MODEL,
      options,
    );
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    failure = { name: error.name, message: error.message };
  }
  return JSON.stringify({ pushed: recorded, items, output, error: failure });
}
