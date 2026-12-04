import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  type AssistantMessage,
  type AssistantMessageEventStream,
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  type Message,
  type Model,
  type RetryPolicy,
  type SimpleStreamOptions,
  type StopReason,
  type TranscriptContext,
  type Usage,
} from "@earendil-works/pi-ai";
import {
  type AgentSession,
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionAPI,
  type InlineExtension,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

import registerCompaction from "../src/index.ts";

export const FIXTURE_PROVIDER_ID = "fixture";
export const FIXTURE_MODEL_ID = "fixture-summarizer";

export const TEST_RETRY_POLICY: RetryPolicy = {
  enabled: true,
  maxRetries: 1,
  baseDelayMs: 1,
  maxAgentDelayMs: 1,
};

export const BACKGROUND_OFF_SETTINGS_PATHS: readonly string[] = [
  fileURLToPath(new URL("./background-off.json", import.meta.url)),
];

export function compactionExtension(retryPolicy: RetryPolicy = TEST_RETRY_POLICY): InlineExtension {
  return (pi: ExtensionAPI): void => {
    registerCompaction(pi, {
      retryPolicy,
      background: { settingsPaths: () => BACKGROUND_OFF_SETTINGS_PATHS },
    });
  };
}

export interface RecordedSummarizationCall {
  readonly systemPrompt: string;
  readonly promptText: string;
  readonly options: SimpleStreamOptions | undefined;
}

export interface ScriptedReply {
  readonly text?: string;
  readonly stopReason?: StopReason;
  readonly errorMessage?: string;
  readonly toolCall?: {
    readonly id: string;
    readonly name: string;
    readonly arguments: Record<string, string>;
  };
  readonly awaitAbort?: boolean;
}

export type CompactionScript = (call: RecordedSummarizationCall, index: number) => ScriptedReply;

export interface CompactionHostOptions {
  readonly provider?: string;
  readonly keepRecentTokens: number;
  readonly reserveTokens: number;
  readonly contextWindow: number;
  readonly maxTokens: number;
  readonly extensionFactories?: readonly InlineExtension[];
  readonly script?: CompactionScript;
}

export interface CompactionHost {
  readonly session: AgentSession;
  readonly sessionManager: SessionManager;
  readonly calls: RecordedSummarizationCall[];
  dispose(): Promise<void>;
}

export const DEFAULT_SCRIPTED_SUMMARY = "## Goal\nfixture summary";

const FIXTURE_CWD = "/compaction-fixture";

function fixtureUsage(): Usage {
  return {
    input: 11,
    output: 7,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 18,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function lastUserText(messages: readonly Message[]): string {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message?.role !== "user") {
      continue;
    }
    const content = message.content;
    if (!Array.isArray(content)) {
      return content;
    }
    return content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("\n");
  }
  return "";
}

function buildReplyMessage(
  model: Model<"anthropic-messages">,
  reply: ScriptedReply,
): AssistantMessage {
  const stopReason = reply.stopReason ?? (reply.toolCall ? "toolUse" : "stop");
  const message: AssistantMessage = {
    role: "assistant",
    content: reply.toolCall
      ? [
          {
            type: "toolCall",
            id: reply.toolCall.id,
            name: reply.toolCall.name,
            arguments: { ...reply.toolCall.arguments },
          },
        ]
      : [{ type: "text", text: reply.text ?? DEFAULT_SCRIPTED_SUMMARY }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: fixtureUsage(),
    stopReason,
    timestamp: Date.now(),
  };
  if (reply.errorMessage !== undefined) {
    message.errorMessage = reply.errorMessage;
  }
  return message;
}

function emitReply(
  stream: AssistantMessageEventStream,
  model: Model<"anthropic-messages">,
  reply: ScriptedReply,
): void {
  const message = buildReplyMessage(model, reply);
  if (message.stopReason === "error" || message.stopReason === "aborted") {
    stream.push({ type: "error", reason: message.stopReason, error: message });
    return;
  }
  if (
    message.stopReason === "stop" ||
    message.stopReason === "length" ||
    message.stopReason === "toolUse" ||
    message.stopReason === "deferred"
  ) {
    stream.push({ type: "done", reason: message.stopReason, message });
    return;
  }
  stream.push({ type: "done", reason: "stop", message: { ...message, stopReason: "stop" } });
}

function abortedReply(reply: ScriptedReply): ScriptedReply {
  return { ...reply, stopReason: "aborted", errorMessage: reply.errorMessage ?? "Aborted" };
}

function fixtureModel(options: CompactionHostOptions): Model<"anthropic-messages"> {
  return {
    id: FIXTURE_MODEL_ID,
    name: "Fixture Summarizer",
    api: "anthropic-messages",
    provider: options.provider ?? FIXTURE_PROVIDER_ID,
    baseUrl: "https://invalid.example",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: options.contextWindow,
    maxTokens: options.maxTokens,
  };
}

function scriptedStream(
  model: Model<"anthropic-messages">,
  reply: ScriptedReply,
  signal: AbortSignal | undefined,
): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  if (!reply.awaitAbort) {
    queueMicrotask(() => {
      emitReply(stream, model, reply);
    });
    return stream;
  }
  if (!signal || signal.aborted) {
    queueMicrotask(() => {
      emitReply(stream, model, abortedReply(reply));
    });
    return stream;
  }
  signal.addEventListener(
    "abort",
    () => {
      emitReply(stream, model, abortedReply(reply));
    },
    { once: true },
  );
  return stream;
}

function recordingSummarizer(
  model: Model<"anthropic-messages">,
  calls: RecordedSummarizationCall[],
  script: CompactionScript | undefined,
) {
  return (
    _model: Model<string>,
    context: TranscriptContext,
    streamOptions?: SimpleStreamOptions,
  ): AssistantMessageEventStream => {
    const call: RecordedSummarizationCall = {
      systemPrompt: getCurrentSystemPrompt(context.messages),
      promptText: lastUserText(context.messages),
      options: streamOptions,
    };
    const index = calls.length;
    calls.push(call);
    const reply = script ? script(call, index) : {};
    return scriptedStream(model, reply, streamOptions?.signal);
  };
}

export async function createCompactionHost(
  options: CompactionHostOptions,
): Promise<CompactionHost> {
  const agentDir = await mkdtemp(join(tmpdir(), "choco-pi-compaction-"));
  const model = fixtureModel(options);
  const provider = model.provider;
  const calls: RecordedSummarizationCall[] = [];

  let session: AgentSession | undefined;
  try {
    const modelRuntime = await ModelRuntime.create({
      refreshOnCreate: false,
      modelsPath: null,
      authPath: join(agentDir, "auth.json"),
      modelsStorePath: join(agentDir, "models-store.json"),
    });
    modelRuntime.registerProvider(provider, {
      api: model.api,
      apiKey: "fixture-api-key",
      models: [model],
      streamSimple: recordingSummarizer(model, calls, options.script),
    });

    const settingsManager = SettingsManager.inMemory({
      compaction: {
        enabled: true,
        reserveTokens: options.reserveTokens,
        keepRecentTokens: options.keepRecentTokens,
      },
    });
    const resourceLoader = new DefaultResourceLoader({
      cwd: FIXTURE_CWD,
      agentDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [...(options.extensionFactories ?? [])],
    });
    await resourceLoader.reload();

    const sessionManager = SessionManager.inMemory(FIXTURE_CWD);
    const created = await createAgentSession({
      cwd: FIXTURE_CWD,
      agentDir,
      model,
      modelRuntime,
      resourceLoader,
      sessionManager,
      settingsManager,
      noTools: "all",
    });
    session = created.session;
    const activeSession = created.session;
    return {
      session: activeSession,
      sessionManager,
      calls,
      dispose: async () => {
        activeSession.dispose();
        await rm(agentDir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    session?.dispose();
    await rm(agentDir, { recursive: true, force: true });
    throw error;
  }
}
