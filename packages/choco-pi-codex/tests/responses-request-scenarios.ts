import {
  normalizeContext,
  type AssistantMessage,
  type ImageContent,
  type Message,
  type Model,
  type TextContent,
  type Tool,
  type ToolCall,
  type ToolResultMessage,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { obj, str } from "@earendil-works/pi-schema";
import { createGrammarToolInputProperties } from "../src/providers/constrained-sampling.ts";
import { buildRequestBody } from "../src/providers/openai-codex/request-body.ts";
import type { OpenAICodexStreamOptions } from "../src/providers/openai-codex/types.ts";
import type {
  ImageGenerationCallBlock,
  WebSearchCallBlock,
} from "../src/providers/openai-responses/native-items.ts";
import {
  CODEX_TOOL_CALL_PROVIDERS,
  convertResponsesMessages,
  convertResponsesTools,
} from "../src/providers/openai-responses/shared.ts";
import { encodeTextSignatureV1 } from "../src/providers/openai-responses/signatures.ts";

type AssistantBlock =
  | AssistantMessage["content"][number]
  | ImageGenerationCallBlock
  | WebSearchCallBlock;
type ToolResultContent = (TextContent | ImageContent)[];

interface AssistantOrigin {
  provider: string;
  api: string;
  model: string;
}

const PNG: ImageContent = { type: "image", data: "UE5H", mimeType: "image/png" };
const ZERO_USAGE: AssistantMessage["usage"] = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const SAME_ORIGIN: AssistantOrigin = {
  provider: "openai-codex",
  api: "openai-codex-responses",
  model: "gpt-5.4",
};
const FOREIGN_ORIGIN: AssistantOrigin = {
  provider: "anthropic",
  api: "anthropic-messages",
  model: "claude-sonnet",
};
const SIBLING_ORIGIN: AssistantOrigin = { ...SAME_ORIGIN, model: "gpt-5.2" };

const READ_TOOL: Tool = {
  name: "read",
  description: "Read a file.",
  parameters: obj({ path: str() }, { open: true }),
};
const PATCH_TOOL: Tool = {
  name: "apply_patch",
  description: "Apply a patch.",
  parameters: obj({ input: str() }),
  constrainedSampling: { type: "grammar", variants: { openai_lark: "start: /.+/" } },
};
const STRICT_TOOL: Tool = {
  name: "lookup",
  description: "Look up a record.",
  parameters: obj({ id: str() }),
  constrainedSampling: { type: "json_schema", strict: "prefer" },
};
const LOADED_TOOL: Tool = {
  name: "mcp__tracker__list_issues",
  description: "List tracker issues.",
  parameters: obj({ project: str() }, { open: true }),
};
const LOADED_GRAMMAR_TOOL: Tool = {
  name: "search_code",
  description: "Search code with a pattern.",
  parameters: obj({ pattern: str() }),
  constrainedSampling: { type: "grammar", variants: { openai_regex: "^[a-z]+$" } },
};
const ALL_TOOLS = [READ_TOOL, PATCH_TOOL, STRICT_TOOL, LOADED_TOOL, LOADED_GRAMMAR_TOOL];
const GRAMMAR_PROPERTIES = createGrammarToolInputProperties(ALL_TOOLS, true);

const REASONING_SIGNATURE = JSON.stringify({
  type: "reasoning",
  id: "rs_1",
  summary: [{ type: "summary_text", text: "Plan the read." }],
  encrypted_content: "encrypted-reasoning",
});

function codexModel(
  id: string,
  input: Model<"openai-codex-responses">["input"],
  compat?: Record<string, boolean>,
): Model<"openai-codex-responses"> {
  const model: Model<"openai-codex-responses"> = {
    id,
    name: id,
    api: "openai-codex-responses",
    provider: "openai-codex",
    baseUrl: "https://chatgpt.com/backend-api",
    reasoning: true,
    input,
    cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0.25 },
    contextWindow: 200_000,
    maxTokens: 100_000,
  };
  if (compat) model.compat = compat;
  return model;
}

const VISION_MODEL = codexModel("gpt-5.4", ["text", "image"]);
const TEXT_ONLY_MODEL = codexModel("gpt-5.4", ["text"]);
const DEFERRING_MODELS = {
  additional: codexModel("gpt-5.4", ["text"], {
    supportsMidConvoSystemMessages: true,
    supportsAdditionalTools: true,
  }),
  search: codexModel("gpt-5.4", ["text"], {
    supportsMidConvoSystemMessages: true,
    supportsToolSearch: true,
  }),
};
const PLAIN_MODEL: Model<"openai-responses"> = {
  id: "plain-model",
  name: "Plain model",
  api: "openai-responses",
  provider: "fixture-provider",
  baseUrl: "https://invalid.example",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 100_000,
  maxTokens: 10_000,
};

function assistantContent(blocks: readonly AssistantBlock[]): AssistantMessage["content"] {
  const content: AssistantMessage["content"] = [];
  const withNativeBlocks: AssistantBlock[] = content;
  withNativeBlocks.push(...blocks);
  return content;
}

function assistant(
  origin: AssistantOrigin,
  blocks: readonly AssistantBlock[],
  stopReason: AssistantMessage["stopReason"] = "toolUse",
): AssistantMessage {
  return {
    role: "assistant",
    content: assistantContent(blocks),
    api: origin.api,
    provider: origin.provider,
    model: origin.model,
    usage: ZERO_USAGE,
    stopReason,
    timestamp: 10,
  };
}

function toolCall(
  id: string,
  name: string,
  args: Record<string, string>,
  namespace?: string,
): ToolCall {
  const call: ToolCall = { type: "toolCall", id, name, arguments: args };
  if (namespace !== undefined) call.namespace = namespace;
  return call;
}

function toolResult(
  toolCallId: string,
  toolName: string,
  content: ToolResultContent,
  details?: ToolResultMessage["details"],
): ToolResultMessage {
  const result: ToolResultMessage = {
    role: "toolResult",
    toolCallId,
    toolName,
    content,
    isError: false,
    timestamp: 20,
  };
  if (details !== undefined) result.details = details;
  return result;
}

const IMAGE_GENERATION_BLOCK: ImageGenerationCallBlock = {
  type: "image_generation_call",
  item: {
    type: "image_generation_call",
    id: "ig_1",
    status: "completed",
    result: "aW1hZ2U=",
    revised_prompt: "A fox.",
  },
};
const WEB_SEARCH_BLOCK: WebSearchCallBlock = {
  type: "web_search_call",
  item: {
    type: "web_search_call",
    id: "ws_1",
    status: "completed",
    action: { type: "search", query: "fox facts" },
  },
};

const SAME_MODEL_ASSISTANT = assistant(SAME_ORIGIN, [
  { type: "thinking", thinking: "Plan the read.", thinkingSignature: REASONING_SIGNATURE },
  { type: "thinking", thinking: "Broken signature.", thinkingSignature: "not-json" },
  { type: "thinking", thinking: "Unsigned thought." },
  {
    type: "text",
    text: "Reading now.",
    textSignature: encodeTextSignatureV1("msg_1", "commentary"),
  },
  { type: "text", text: "Unsigned text." },
  { type: "text", text: "Long id.", textSignature: encodeTextSignatureV1("msg_" + "x".repeat(70)) },
  toolCall("call_1|fc_1", "read", { path: "a.ts" }, "files"),
  toolCall("call_2|fc_2", "apply_patch", { input: "*** Begin Patch" }, "patch"),
  toolCall("call_3|item_3", "read", { path: "b.ts" }),
  toolCall("call_4", "read", { path: "c.ts" }),
  toolCall("call_7|fc_7", "read", { path: "d.png" }),
  IMAGE_GENERATION_BLOCK,
  WEB_SEARCH_BLOCK,
]);

const SAME_MODEL_MESSAGES: Message[] = [
  { role: "user", content: "Start.", timestamp: 1 },
  { role: "user", content: [{ type: "text", text: "Look:" }, PNG], timestamp: 2 },
  SAME_MODEL_ASSISTANT,
  toolResult("call_1|fc_1", "read", [{ type: "text", text: "file body" }]),
  toolResult("call_1|fc_1", "read", [{ type: "text", text: "duplicate" }]),
  toolResult("call_2|fc_2", "apply_patch", [{ type: "text", text: "patched" }]),
  toolResult("call_3|item_3", "read", [{ type: "text", text: "see image" }, PNG]),
  toolResult("call_4", "read", [{ type: "text", text: "web" }], {
    webRun: { encrypted_output: "encrypted-web-run" },
  }),
  toolResult("call_7|fc_7", "read", [PNG]),
  assistant(SAME_ORIGIN, [toolCall("call_5|fc_5", "read", { path: "e.ts" })], "error"),
  assistant(SAME_ORIGIN, [toolCall("call_6|fc_6", "read", { path: "f.ts" })]),
  { role: "user", content: "Next.", timestamp: 30 },
];

const FOREIGN_MESSAGES: Message[] = [
  { role: "user", content: [{ type: "text", text: "Look:" }, PNG, PNG], timestamp: 1 },
  assistant(FOREIGN_ORIGIN, [
    { type: "thinking", thinking: "Reasoned." },
    { type: "thinking", thinking: "", thinkingSignature: "redacted-payload", redacted: true },
    { type: "thinking", thinking: "   " },
    { type: "text", text: "Answer.", textSignature: encodeTextSignatureV1("msg_foreign") },
    { ...toolCall("toolu_01|item/with+chars", "read", { path: "a.ts" }), thoughtSignature: "sig" },
    toolCall("toolu.no.pipe", "read", { path: "b.ts" }),
  ]),
  toolResult("toolu_01|item/with+chars", "read", [{ type: "text", text: "body" }, PNG]),
  toolResult("toolu.no.pipe", "read", []),
  assistant(SIBLING_ORIGIN, [
    { type: "thinking", thinking: "Sibling plan.", thinkingSignature: REASONING_SIGNATURE },
    {
      type: "text",
      text: "Sibling text.",
      textSignature: encodeTextSignatureV1("msg_s", "final_answer"),
    },
    toolCall("call_9|fc_9", "read", { path: "c.ts" }, "files"),
  ]),
  toolResult("call_9|fc_9", "read", [{ type: "text", text: "sibling body" }]),
];

const DEFERRED_MESSAGES: Message[] = [
  { role: "user", content: "Find issues.", timestamp: 1 },
  {
    role: "system",
    content: "Loaded tracker tools.",
    toolsAdded: [LOADED_TOOL, LOADED_GRAMMAR_TOOL],
    timestamp: 2,
  },
  assistant(SIBLING_ORIGIN, [
    toolCall("call_l|fc_l", "mcp__tracker__list_issues", { project: "pi" }, "mcp__tracker"),
    toolCall("call_g|fc_g", "search_code", { pattern: "fox" }, "code"),
  ]),
  toolResult("call_l|fc_l", "mcp__tracker__list_issues", [{ type: "text", text: "[]" }]),
  toolResult("call_g|fc_g", "search_code", [{ type: "text", text: "none" }]),
  { role: "system", content: "", toolsAdded: [READ_TOOL], timestamp: 3 },
];

const INLINE_SYSTEM_MESSAGES: Message[] = [
  { role: "user", content: "Hello.", timestamp: 1 },
  { role: "system", content: "Be brief.", timestamp: 2 },
  assistant(SAME_ORIGIN, [toolCall("call_x|fc_x", "read", { path: "a.ts" })]),
  toolResult("call_x|fc_x", "read", [{ type: "text", text: "body" }]),
];

function transcript(messages: Message[], tools: Tool[]): TranscriptContext {
  return normalizeContext({ systemPrompt: "Base instructions.", tools, messages });
}

function requestOptions(overrides: OpenAICodexStreamOptions = {}): OpenAICodexStreamOptions {
  return {
    sessionId: "session-characterization",
    grammarToolInputProperties: GRAMMAR_PROPERTIES,
    ...overrides,
  };
}

const TUNED_OPTIONS: OpenAICodexStreamOptions = {
  reasoning: "high",
  reasoningSummary: "detailed",
  serviceTier: "priority",
  temperature: 0.2,
  textVerbosity: "medium",
  toolChoice: "none",
};

export const requestScenarios = {
  "same-model history with native items": () =>
    JSON.stringify(
      buildRequestBody(VISION_MODEL, transcript(SAME_MODEL_MESSAGES, ALL_TOOLS), requestOptions()),
    ),
  "foreign history on a text-only model": () =>
    JSON.stringify(
      buildRequestBody(
        TEXT_ONLY_MODEL,
        transcript(FOREIGN_MESSAGES, [READ_TOOL]),
        requestOptions(),
      ),
    ),
  "deferred tools as additional_tools": () =>
    JSON.stringify(
      buildRequestBody(
        DEFERRING_MODELS.additional,
        transcript(DEFERRED_MESSAGES, [PATCH_TOOL, STRICT_TOOL]),
        requestOptions(TUNED_OPTIONS),
      ),
    ),
  "deferred tools as tool_search": () =>
    JSON.stringify(
      buildRequestBody(
        DEFERRING_MODELS.search,
        transcript(DEFERRED_MESSAGES, [PATCH_TOOL, STRICT_TOOL]),
        requestOptions({ reasoning: "minimal" }),
      ),
    ),
  "deferred tools without grammar support": () =>
    JSON.stringify(
      buildRequestBody(
        DEFERRING_MODELS.additional,
        transcript(DEFERRED_MESSAGES, [READ_TOOL, STRICT_TOOL]),
        { sessionId: "session-plain" },
      ),
    ),
  "inline system prompt for a non-reasoning foreign provider": () =>
    JSON.stringify(
      convertResponsesMessages(
        PLAIN_MODEL,
        transcript(INLINE_SYSTEM_MESSAGES, [READ_TOOL]),
        CODEX_TOOL_CALL_PROVIDERS,
        {
          includeSystemPrompt: true,
          leadingSystemHandled: false,
          supportsMidConvoSystemMessages: true,
        },
      ),
    ),
  "deferred tool conversion with strict and grammar sampling": () =>
    JSON.stringify(
      convertResponsesTools(ALL_TOOLS, {
        strict: null,
        supportsStrictMode: true,
        supportsOpenAIGrammarTools: true,
        deferLoading: true,
      }),
    ),
  "tool conversion without strict mode support": () =>
    JSON.stringify(
      convertResponsesTools([READ_TOOL, STRICT_TOOL, PATCH_TOOL], { supportsStrictMode: false }),
    ),
} satisfies Record<string, () => string>;
