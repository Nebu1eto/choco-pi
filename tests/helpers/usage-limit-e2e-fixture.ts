import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createAssistantMessageEventStream,
  InMemoryCredentialStore,
  InMemoryModelsStore,
  type Api,
  type AssistantMessage,
  type Context,
  type Model,
} from "@earendil-works/pi-ai";
import {
  AgentSession,
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";

import type { OnUsageLimit } from "../../profile/extensions/lib/usage-limit-contract.ts";
import { compile, num, obj, str } from "@earendil-works/pi-schema";
import {
  isRuntimeMap,
  isString,
  type RuntimeValue,
} from "../../profile/extensions/lib/runtime-values.ts";
import { globalPropertyValue, hasFunctions, ownPropertyValue } from "./runtime-load.ts";
import type { AgentRecord } from "../../packages/choco-pi-subagents/src/types.ts";

// SAFETY: Custom provider API identifiers are runtime strings accepted by registerProvider.
const E2E_API = "usage-limit-e2e-api" as Api;

function fakeModel(provider: string, id: string): Model<Api> {
  return {
    id,
    name: id,
    api: E2E_API,
    provider,
    baseUrl: "http://127.0.0.1.invalid",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32_000,
    maxTokens: 2_000,
  };
}

export const CODEX_MODEL = fakeModel("openai-codex", "e2e-codex");
export const CLAUDE_MODEL = fakeModel("anthropic", "e2e-claude");
export const FABLE_MODEL = fakeModel("anthropic", "claude-fable-5-2");
export const OUTSIDE_MODEL = fakeModel("e2e-outside", "e2e-outside");
const FAKE_MODELS = [CODEX_MODEL, CLAUDE_MODEL, FABLE_MODEL, OUTSIDE_MODEL];

export const CODEX_LIMIT_TEXT = "Codex usage limit reached (plus plan). Resets in ~5m.";
export const ANTHROPIC_LIMIT_TEXT =
  '429 {"type":"error","error":{"type":"rate_limit_error","message":"Error"}}';

export const E2E_AGENT_TYPE = "e2e-worker";

export const E2E_SPAWN_MODEL = { model: modelKey(CODEX_MODEL), thinking: "medium" } as const;

export type ScriptedReply = { kind: "text"; text: string } | { kind: "error"; message: string };

export type ProviderRequest = {
  provider: string;
  modelId: string;
  lastText: string;
};

function modelKey(model: { provider: string; id: string }): string {
  return `${model.provider}/${model.id}`;
}

function messageText(content: Context["messages"][number]["content"]): string {
  if (isString(content)) return content;
  return content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

function assistantMessage(model: Model<Api>, reply: ScriptedReply): AssistantMessage {
  return {
    role: "assistant",
    content: reply.kind === "text" ? [{ type: "text", text: reply.text }] : [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: reply.kind === "text" ? "stop" : "error",
    ...(reply.kind === "error" && { errorMessage: reply.message }),
    timestamp: Date.now(),
  };
}

function replyStream(model: Model<Api>, reply: ScriptedReply) {
  const stream = createAssistantMessageEventStream();
  const message = assistantMessage(model, reply);
  stream.push({ type: "start", partial: message });
  if (reply.kind === "text") {
    stream.push({ type: "text_start", contentIndex: 0, partial: message });
    stream.push({ type: "text_end", contentIndex: 0, content: reply.text, partial: message });
    stream.push({ type: "done", reason: "stop", message });
  } else {
    stream.push({ type: "error", reason: "error", error: message });
  }
  stream.end();
  return stream;
}

export class ScriptedProviders {
  readonly requests: ProviderRequest[] = [];
  private readonly scripts = new Map<string, ScriptedReply[]>();

  script(model: Model<Api>, ...replies: ScriptedReply[]): void {
    const key = modelKey(model);
    this.scripts.set(key, [...(this.scripts.get(key) ?? []), ...replies]);
  }

  requestsFor(model: Model<Api>): ProviderRequest[] {
    return this.requests.filter(
      (request) => request.provider === model.provider && request.modelId === model.id,
    );
  }

  private readonly providerIds: readonly string[];

  constructor(providerIds: readonly string[]) {
    this.providerIds = providerIds;
  }

  readonly factory: ExtensionFactory = (pi) => {
    for (const provider of this.providerIds) {
      pi.registerProvider(provider, {
        baseUrl: "http://127.0.0.1.invalid",
        apiKey: "inert",
        api: E2E_API,
        authHeader: false,
        models: FAKE_MODELS.filter((model) => model.provider === provider),
        streamSimple: (activeModel, context) => {
          const prompts = context.messages
            .filter((message) => message.role !== "assistant")
            .map((message) => messageText(message.content))
            .filter((text) => !text.startsWith("<system-reminder>"));
          this.requests.push({
            provider: activeModel.provider,
            modelId: activeModel.id,
            lastText: prompts.at(-1) ?? "",
          });
          const reply = this.scripts.get(modelKey(activeModel))?.shift() ?? {
            kind: "text",
            text: "ok",
          };
          return replyStream(activeModel, reply);
        },
      });
    }
  };
}

type ManagerRegistry = {
  getRecord(id: string): AgentRecord | undefined;
};

const agentRecordFields = compile(
  obj(
    {
      id: str(),
      type: str(),
      description: str(),
      status: str(),
      toolUses: num(),
      startedAt: num(),
      compactionCount: num(),
    },
    { open: true },
  ),
);

function isAgentRecord(value: RuntimeValue): value is AgentRecord {
  if (!agentRecordFields.check(value)) return false;
  const session = ownPropertyValue(value, "session");
  return session === undefined || session instanceof AgentSession;
}

export function managerRegistry(): ManagerRegistry {
  const entry = globalPropertyValue(Symbol.for("pi-subagents:manager"));
  if (!hasFunctions(entry, ["getRecord"])) {
    throw new Error("pi-subagents:manager registry is not published.");
  }
  return {
    getRecord: (id) => {
      const record = entry.getRecord(id);
      if (record === undefined) return undefined;
      if (!isAgentRecord(record))
        throw new Error(`pi-subagents:manager returned a malformed record for ${id}`);
      return record;
    },
  };
}

export function usageLimitPolicyOwners(): string[] | undefined {
  const map = globalPropertyValue(Symbol.for("choco-pi.usage-limit-policy"));
  if (!isRuntimeMap(map)) return undefined;
  return [...map.keys()].filter((owner) => isString(owner));
}

export type UsageLimitE2eOptions = {
  preference: OnUsageLimit;
  parentModel: Model<Api>;
  factories: readonly ExtensionFactory[];
  retry?: { enabled: boolean; maxRetries?: number; baseDelayMs?: number };
  subagentsSettings?: Record<string, RuntimeValue>;
  projectSettings?: Record<string, RuntimeValue>;
  projectExtensions?: Record<string, string>;
  omitProviders?: readonly string[];
};

const SCRUBBED_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "SYNTHETIC_API_KEY",
] as const;

export type UsageLimitE2e = {
  root: string;
  cwd: string;
  agentDir: string;
  session: AgentSession;
  pi: ExtensionAPI;
  providers: ScriptedProviders;
  usageEvents: RuntimeValue[];
  fetchCalls: string[];
  close(): Promise<void>;
};

const FALLBACK_OVERRIDE = {
  tiers: {
    e2e: { primary: [modelKey(CLAUDE_MODEL), modelKey(CODEX_MODEL)], secondary: [] },
  },
  lastResort: [],
};

const AGENT_FILE = `---
description: Usage-limit end-to-end worker
model: ${modelKey(CODEX_MODEL)}
thinking: medium
prompt_mode: replace
extensions: true
skills: false
output_transcript: false
---

Answer the task in one line.
`;

type E2eAgentSettings = {
  agentOnUsageLimit: UsageLimitE2eOptions["preference"];
  chocoPi?: { subagents: NonNullable<UsageLimitE2eOptions["subagentsSettings"]> };
};

type E2eLayout = {
  root: string;
  agentDir: string;
  cwd: string;
  sessionDir: string;
  projectPi: string;
};

async function writeE2eProfile(options: UsageLimitE2eOptions): Promise<E2eLayout> {
  const root = await mkdtemp(join(tmpdir(), "choco-usage-limit-e2e-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  const sessionDir = join(root, "sessions");
  const projectPi = join(cwd, ".pi");
  await Promise.all([
    mkdir(agentDir, { recursive: true }),
    mkdir(join(projectPi, "agents"), { recursive: true }),
    mkdir(join(projectPi, "extensions"), { recursive: true }),
    mkdir(sessionDir, { recursive: true }),
  ]);
  const agentSettings: E2eAgentSettings = { agentOnUsageLimit: options.preference };
  if (options.subagentsSettings !== undefined) {
    agentSettings.chocoPi = { subagents: options.subagentsSettings };
  }
  await Promise.all([
    writeFile(join(agentDir, "settings.json"), JSON.stringify(agentSettings)),
    writeFile(join(agentDir, "model-fallbacks.json"), JSON.stringify(FALLBACK_OVERRIDE)),
    writeFile(join(projectPi, "agents", `${E2E_AGENT_TYPE}.md`), AGENT_FILE),
    writeFile(join(projectPi, "settings.json"), JSON.stringify(options.projectSettings ?? {})),
    ...Object.entries(options.projectExtensions ?? {}).map(([name, source]) =>
      writeFile(join(projectPi, "extensions", name), source),
    ),
  ]);
  return { root, agentDir, cwd, sessionDir, projectPi };
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function isolateProcess(layout: E2eLayout, fetchCalls: string[]): () => void {
  const previousCwd = process.cwd();
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR;
  const previousFetch = globalThis.fetch;
  const previousEnv = SCRUBBED_ENV.map((name) => [name, process.env[name]] as const);
  for (const name of SCRUBBED_ENV) delete process.env[name];
  process.chdir(layout.cwd);
  process.env.PI_CODING_AGENT_DIR = layout.agentDir;
  process.env.PI_CODING_AGENT_SESSION_DIR = layout.sessionDir;
  globalThis.fetch = (input) => {
    fetchCalls.push(input instanceof Request ? input.url : String(input));
    return Promise.reject(new Error("Network access is disabled in usage-limit end-to-end tests."));
  };
  return () => {
    globalThis.fetch = previousFetch;
    restoreEnv("PI_CODING_AGENT_DIR", previousAgentDir);
    restoreEnv("PI_CODING_AGENT_SESSION_DIR", previousSessionDir);
    for (const [name, value] of previousEnv) {
      if (value !== undefined) process.env[name] = value;
    }
    process.chdir(previousCwd);
  };
}

async function inertModelRuntime(providerIds: readonly string[]): Promise<ModelRuntime> {
  const credentials = new InMemoryCredentialStore();
  for (const provider of providerIds) {
    await credentials.modify(provider, () => Promise.resolve({ type: "api_key", key: "inert" }));
  }
  return ModelRuntime.create({
    credentials,
    modelsStore: new InMemoryModelsStore(),
    allowModelNetwork: false,
    refreshOnCreate: false,
    modelsPath: null,
  });
}

function scriptedProviderIds(options: UsageLimitE2eOptions): string[] {
  const omitted = new Set(options.omitProviders ?? []);
  return [...new Set(FAKE_MODELS.map((model) => model.provider))].filter(
    (provider) => !omitted.has(provider),
  );
}

async function startE2eSession(options: UsageLimitE2eOptions, layout: E2eLayout) {
  const { cwd, agentDir, sessionDir } = layout;
  const providerIds = scriptedProviderIds(options);
  const providers = new ScriptedProviders(providerIds);
  const usageEvents: RuntimeValue[] = [];
  let captured: ExtensionAPI | undefined;
  const capture: ExtensionFactory = (pi) => {
    captured = pi;
    pi.events.on("subagents:usage_limit", (payload) => {
      usageEvents.push(payload);
    });
  };
  const settings = SettingsManager.inMemory({
    retry: options.retry ?? { enabled: false },
  });
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager: settings,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [providers.factory, ...options.factories, capture],
  });
  await loader.reload();
  const modelRuntime = await inertModelRuntime(providerIds);
  const { session } = await createAgentSession({
    cwd,
    model: options.parentModel,
    modelRuntime,
    resourceLoader: loader,
    sessionManager: SessionManager.create(cwd, sessionDir),
    settingsManager: settings,
    noTools: "all",
  });
  await session.bindExtensions({});
  const pi = captured;
  if (!pi) throw new Error("Capture extension did not initialise.");
  return { session, pi, providers, usageEvents };
}

export async function createUsageLimitE2e(options: UsageLimitE2eOptions): Promise<UsageLimitE2e> {
  const layout = await writeE2eProfile(options);
  const { root, cwd, agentDir } = layout;
  const fetchCalls: string[] = [];
  const restore = isolateProcess(layout, fetchCalls);
  try {
    const { session, pi, providers, usageEvents } = await startE2eSession(options, layout);
    return {
      root,
      cwd,
      agentDir,
      session,
      pi,
      providers,
      usageEvents,
      fetchCalls,
      close: async () => {
        try {
          await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
          session.dispose();
        } finally {
          restore();
          await rm(root, { recursive: true, force: true });
        }
      },
    };
  } catch (error) {
    restore();
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

export async function waitFor(
  predicate: () => boolean,
  timeoutMs = 3_000,
  label = "test condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}.`);
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

export async function delay(ms: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

type ToolResult = { content: readonly { type: string; text?: string }[] };

export function resultText(result: ToolResult): string {
  return result.content.flatMap((item) => (item.text === undefined ? [] : [item.text])).join("\n");
}

let toolCallCounter = 0;

export async function runTool(
  session: AgentSession,
  name: string,
  params: Record<string, RuntimeValue>,
): Promise<ToolResult> {
  const definition = session.extensionRunner.getToolDefinition(name);
  if (!definition) throw new Error(`Tool ${name} is not registered.`);
  toolCallCounter += 1;
  const toolCallId = "usage-limit-e2e-" + String(toolCallCounter);
  const signal = new AbortController().signal;
  return definition.execute(
    toolCallId,
    params,
    signal,
    () => undefined,
    session.extensionRunner.createToolContext(toolCallId, signal),
  );
}

export function customEntries(session: AgentSession, customType: string): RuntimeValue[] {
  return session.sessionManager
    .getEntries()
    .filter(
      (entry) =>
        (entry.type === "custom_message" || entry.type === "custom") &&
        entry.customType === customType,
    );
}
