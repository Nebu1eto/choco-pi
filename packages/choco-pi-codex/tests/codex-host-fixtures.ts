import type { Api, Message, Model } from "@earendil-works/pi-ai";
import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import { arr, bool, compile, lit, num, obj, str, union } from "@earendil-works/pi-schema";
import type { CodeModeRegistration } from "@choco-pi/code-mode/tools/code-mode/tools";
import type { registerCodexEvents } from "../src/extension/events.ts";

type CodexEventParameters = Parameters<typeof registerCodexEvents>;

/** The collaborator registrations registerCodexEvents receives besides the API and runtime. */
export interface CodexEventDependencies {
  tools: CodexEventParameters[2];
  ui: CodexEventParameters[3];
  codeMode: CodexEventParameters[4];
  proxyProvider: CodexEventParameters[5];
}

export function defaultCodeModeRegistration(): CodeModeRegistration {
  return {
    prepare: () => Promise.resolve(),
    refreshPromptTools: (systemPrompt) => systemPrompt,
    checkpointNotebook: () => Promise.resolve(),
    shutdownHost: () => Promise.resolve(),
    shutdown: () => Promise.resolve(),
  };
}

export function defaultCodexEventDependencies(): CodexEventDependencies {
  return {
    tools: { applyConfig: () => undefined, ensureOptionalTools: () => undefined },
    ui: {
      invalidateUsageStatus: () => undefined,
      applyConfig: () => undefined,
      refreshUsageStatus: () => Promise.resolve(),
    },
    codeMode: defaultCodeModeRegistration(),
    proxyProvider: { applyConfig: () => undefined, shutdown: () => undefined },
  };
}

export function makeCodexEventDependencies(
  overrides: Partial<CodexEventDependencies> = {},
): CodexEventDependencies {
  return { ...defaultCodexEventDependencies(), ...overrides };
}

export function defaultCodexModel(): Model<Api> {
  return {
    id: "gpt-6-astra",
    name: "gpt-6-astra",
    api: "openai-codex-responses",
    provider: "openai-codex",
    baseUrl: "https://chatgpt.com/backend-api",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 272_000,
    maxTokens: 128_000,
  };
}

export function makeCodexModel(overrides: Partial<Model<Api>> = {}): Model<Api> {
  return { ...defaultCodexModel(), ...overrides };
}

const textContentSchema = obj({ type: lit("text"), text: str() }, { open: true });
const userTextMessageSchema = obj(
  { role: lit("user"), content: str(), timestamp: num() },
  { open: true },
);
const toolResultTextMessageSchema = obj(
  {
    role: lit("toolResult"),
    toolCallId: str(),
    toolName: str(),
    content: arr(textContentSchema),
    isError: bool(),
    timestamp: num(),
  },
  { open: true },
);
const isTextMessageList = compile(
  arr(union([userTextMessageSchema, toolResultTextMessageSchema])),
).check;

/** Validates a list of the plain user and text tool-result messages these tests build. */
export function textMessages(value: RuntimeValue): Message[] {
  if (!isTextMessageList(value)) throw new Error("expected user and text tool-result messages");
  return value;
}
