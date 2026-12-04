import { isJsonObject } from "@choco-pi/code-mode/runtime-values";
import {
  clampThinkingLevel,
  getCurrentSystemPrompt,
  getInitialSystemMessage,
  getSystemMessageText,
  resolveTranscript,
  type Api,
  type Model,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  CODEX_TOOL_CALL_PROVIDERS,
  convertResponsesMessages,
  convertResponsesTools,
  splitDeferredTools,
} from "../openai-responses/shared.ts";
import { OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH } from "./constants.ts";
import type { OpenAICodexStreamOptions, ResponsesBody } from "./types.ts";

interface ModelCompat {
  supportsStrictMode?: boolean | undefined;
  supportsAdditionalTools?: boolean | undefined;
  supportsToolSearch?: boolean | undefined;
  supportsMidConvoSystemMessages?: boolean | undefined;
}

function isModelCompat<Value>(value: Value): value is Value & ModelCompat {
  return isJsonObject(value);
}

function isThinkingLevelMap<Value>(
  value: Value,
): value is Value & Record<string, string | null | undefined> {
  return isJsonObject(value);
}

function clampOpenAIPromptCacheKey(key: string | undefined): string | undefined {
  if (key === undefined) return undefined;
  const chars = Array.from(key);
  if (chars.length <= OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH) return key;
  return chars.slice(0, OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH).join("");
}

function clampReasoningEffort(modelId: string, effort: string): string {
  if (effort === "none") return effort;
  const id = modelId.includes("/") ? (modelId.split("/").pop() ?? modelId) : modelId;
  const gpt5MinorMatch = /^gpt-5\.(\d+)/.exec(id);
  const gpt5Minor = gpt5MinorMatch ? Number.parseInt(gpt5MinorMatch[1]!, 10) : undefined;
  if (gpt5Minor !== undefined && gpt5Minor >= 2 && effort === "minimal") return "low";
  if (id === "gpt-5.1" && effort === "xhigh") return "high";
  if (id === "gpt-5.1-codex-mini")
    return effort === "high" || effort === "xhigh" ? "high" : "medium";
  return effort;
}

type DeferredToolsMode = "additional-tools" | "tool-search" | undefined;

function deferredToolsModeFor(compat: ModelCompat | undefined): DeferredToolsMode {
  if (compat?.supportsAdditionalTools) return "additional-tools";
  if (compat?.supportsToolSearch) return "tool-search";
  return undefined;
}

function allowedToolCallProvidersFor(
  provider: string,
  supportsOpenAIGrammarTools: boolean,
): ReadonlySet<string> {
  if (!supportsOpenAIGrammarTools || CODEX_TOOL_CALL_PROVIDERS.has(provider)) {
    return CODEX_TOOL_CALL_PROVIDERS;
  }
  return new Set([...CODEX_TOOL_CALL_PROVIDERS, provider]);
}

function requestInstructions(
  resolvedContext: ReturnType<typeof resolveTranscript>,
  supportsMidConvoSystemMessages: boolean | undefined,
): string {
  if (!supportsMidConvoSystemMessages) return getCurrentSystemPrompt(resolvedContext.messages);
  const initialSystemMessage = getInitialSystemMessage(resolvedContext.messages);
  return initialSystemMessage ? getSystemMessageText(initialSystemMessage) : "";
}

function requestedReasoningEffort<TApi extends Api>(
  model: Model<TApi>,
  options: OpenAICodexStreamOptions | undefined,
): string | undefined {
  if (options?.reasoningEffort !== undefined) return options.reasoningEffort;
  const clampedReasoning = options?.reasoning
    ? clampThinkingLevel(model, options.reasoning)
    : undefined;
  return clampedReasoning === "off" ? undefined : clampedReasoning;
}

function mappedReasoningEffort<TApi extends Api>(
  model: Model<TApi>,
  reasoningEffort: string,
): string {
  const thinkingLevelMap = isThinkingLevelMap(model.thinkingLevelMap)
    ? model.thinkingLevelMap
    : undefined;
  if (reasoningEffort === "none") return thinkingLevelMap?.off ?? "none";
  return thinkingLevelMap?.[reasoningEffort] ?? reasoningEffort;
}

function requestReasoning<TApi extends Api>(
  model: Model<TApi>,
  options: OpenAICodexStreamOptions | undefined,
): ResponsesBody["reasoning"] {
  const reasoningEffort = requestedReasoningEffort(model, options);
  if (reasoningEffort !== undefined) {
    return {
      effort: clampReasoningEffort(model.id, mappedReasoningEffort(model, reasoningEffort)),
      summary: options?.reasoningSummary ?? "auto",
    };
  }
  if (model.reasoning && model.thinkingLevelMap?.off !== null) {
    return { effort: model.thinkingLevelMap?.off ?? "none" };
  }
  return undefined;
}

function applyOptionalRequestFields(
  body: ResponsesBody,
  options: OpenAICodexStreamOptions | undefined,
): void {
  if (options?.sessionId) {
    body.client_metadata = { session_id: options.sessionId, thread_id: options.sessionId };
  }
  if (options?.temperature !== undefined) body.temperature = options.temperature;
  const serviceTier = options?.serviceTier;
  if (serviceTier !== undefined) body.service_tier = serviceTier;
}

function baseRequestBody(
  modelId: string,
  instructions: string,
  input: ResponsesBody["input"],
  options: OpenAICodexStreamOptions | undefined,
): ResponsesBody {
  return {
    model: modelId,
    store: false,
    stream: true,
    instructions: instructions || "You are a helpful assistant.",
    input,
    text: {
      verbosity: options?.textVerbosity ?? "low",
    },
    include: ["reasoning.encrypted_content"],
    prompt_cache_key: clampOpenAIPromptCacheKey(options?.sessionId),
    tool_choice: options?.toolChoice ?? "auto",
    parallel_tool_calls: true,
  };
}

export function buildRequestBody<TApi extends Api>(
  model: Model<TApi>,
  context: TranscriptContext,
  options?: OpenAICodexStreamOptions,
): ResponsesBody {
  const compat = isModelCompat(model.compat) ? model.compat : undefined;
  const supportsStrictMode = compat?.supportsStrictMode ?? true;
  const deferredToolsMode = deferredToolsModeFor(compat);
  const grammarToolInputProperties =
    options?.grammarToolInputProperties ?? new Map<string, string>();
  const supportsOpenAIGrammarTools = grammarToolInputProperties.size > 0;
  const resolvedContext = resolveTranscript(context, compat?.supportsMidConvoSystemMessages);
  const instructions = requestInstructions(resolvedContext, compat?.supportsMidConvoSystemMessages);
  const toolPlacement = splitDeferredTools(resolvedContext, deferredToolsMode !== undefined);
  const messages = convertResponsesMessages(
    model,
    resolvedContext,
    allowedToolCallProvidersFor(model.provider, supportsOpenAIGrammarTools),
    {
      includeSystemPrompt: false,
      supportsMidConvoSystemMessages: compat?.supportsMidConvoSystemMessages,
      grammarToolInputProperties,
      deferredTools: toolPlacement.deferred,
      deferredToolsMode,
      toolOptions: { supportsStrictMode, supportsOpenAIGrammarTools },
    },
  );

  const body = baseRequestBody(model.id, instructions, messages, options);
  applyOptionalRequestFields(body, options);

  if (toolPlacement.immediate.length > 0) {
    body.tools = convertResponsesTools(toolPlacement.immediate, {
      strict: null,
      supportsStrictMode,
      supportsOpenAIGrammarTools,
    });
  }

  const reasoning = requestReasoning(model, options);
  if (reasoning) body.reasoning = reasoning;
  return body;
}
