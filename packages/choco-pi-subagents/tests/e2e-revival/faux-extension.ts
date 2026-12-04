import { appendFile } from "node:fs/promises";

import {
  createFauxCore,
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  type AssistantMessage,
  type Message,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import type {
  Corroboration,
  UsageLimitClassification,
  UsageLimitClassifyInput,
  UsageLimitPolicy,
} from "../../src/usage-limit-seam.ts";
import {
  CHILD_CONTINUED_TEXT,
  CHILD_DONE_TEXT,
  CHILD_QUOTA,
  CHILD_QUOTA_RESUMED_TEXT,
  CHILD_REVIVED_TEXT,
  CHILD_SLEEP,
  DEFAULT_RESET_MS,
  DEFAULT_SLEEP_S,
  ENV_LOG,
  ENV_RESET_MS,
  ENV_REVIVAL_MARKER,
  ENV_SLEEP_S,
  FAUX_MODEL,
  FAUX_PROVIDER,
  MAIN_ACK_TEXT,
  MAIN_SPAWN_QUOTA,
  MAIN_SPAWN_SLEEP,
  QUOTA_MARKER,
  RELOAD_COMMAND,
} from "./protocol.ts";
import { promiseFrom } from "../../src/promise-from.ts";
import { isRuntimeMap, type RuntimeValue } from "@choco-pi/shared/runtime-values";

const USAGE_LIMIT_POLICY_SYMBOL = Symbol.for("choco-pi.usage-limit-policy");

type LogValue = string | number | boolean | undefined;

const logPath = process.env[ENV_LOG];
let logWrites: Promise<void> = Promise.resolve();

function log(kind: string, details: Record<string, LogValue>): void {
  if (logPath === undefined) return;
  const line = `${JSON.stringify({ at: Date.now(), pid: process.pid, kind, ...details })}\n`;
  logWrites = logWrites
    .then(() => appendFile(logPath, line))
    .catch((cause: unknown) => {
      const reason = cause instanceof Error ? cause.message : String(cause);
      process.stderr.write(`e2e-revival log write failed: ${reason}\n`);
    });
}

function positiveNumber(raw: string | undefined, fallback: number): number {
  const parsed = raw === undefined ? Number.NaN : Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const resetMs = positiveNumber(process.env[ENV_RESET_MS], DEFAULT_RESET_MS);
const sleepSeconds = positiveNumber(process.env[ENV_SLEEP_S], DEFAULT_SLEEP_S);
const revivalMarker = process.env[ENV_REVIVAL_MARKER]?.trim() ?? "";

function messageText(message: Message): string {
  if (message.role === "system") return "";
  if (message.role === "assistant") {
    return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
  }
  if (message.role === "user") {
    if (Array.isArray(message.content)) {
      return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
    }
    return message.content;
  }
  return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

function excerpt(text: string): string {
  return text.length > 300 ? `${text.slice(0, 300)}...` : text;
}

function isSubstantiveUser(message: Message): boolean {
  return (
    message.role === "user" && !messageText(message).trimStart().startsWith("<system-reminder>")
  );
}

interface ReplyFacts {
  turns: Message[];
  userTexts: string[];
  lastAssistant: number;
  afterAssistant: Message[];
  newInputs: string[];
}

function replyFacts(messages: readonly Message[]): ReplyFacts {
  const turns = messages.filter((message) => message.role !== "system");
  const userTexts = turns.filter((message) => message.role === "user").map(messageText);
  let lastAssistant = -1;
  turns.forEach((message, index) => {
    if (message.role === "assistant") lastAssistant = index;
  });
  const afterAssistant = turns.slice(lastAssistant + 1);
  const newInputs = afterAssistant.filter(isSubstantiveUser).map(messageText);
  return { turns, userTexts, lastAssistant, afterAssistant, newInputs };
}

function sleepChildReply(facts: ReplyFacts): AssistantMessage {
  const followUps = facts.newInputs.filter((text) => !text.includes(CHILD_SLEEP));
  const interruption =
    revivalMarker === "" ? undefined : followUps.find((text) => text.includes(revivalMarker));
  if (interruption !== undefined) {
    log("provider_call", {
      role: "child-sleep",
      action: "revived-answer",
      prompt: excerpt(interruption),
    });
    return fauxAssistantMessage(fauxText(CHILD_REVIVED_TEXT));
  }
  if (facts.afterAssistant.some((message) => message.role === "toolResult")) {
    log("provider_call", { role: "child-sleep", action: "done-answer" });
    return fauxAssistantMessage(fauxText(CHILD_DONE_TEXT));
  }
  if (facts.lastAssistant === -1) {
    log("provider_call", { role: "child-sleep", action: "bash", seconds: sleepSeconds });
    return fauxAssistantMessage(
      fauxToolCall("bash", { command: `sleep ${sleepSeconds}`, timeout: sleepSeconds + 60 }),
    );
  }
  log("provider_call", {
    role: "child-sleep",
    action: "continued-answer",
    prompt: excerpt(followUps.at(-1) ?? ""),
  });
  return fauxAssistantMessage(fauxText(CHILD_CONTINUED_TEXT));
}

function quotaChildReply(facts: ReplyFacts): AssistantMessage {
  const followUps = facts.turns
    .filter(isSubstantiveUser)
    .map(messageText)
    .filter((text) => !text.includes(CHILD_QUOTA));
  if (followUps.length > 0) {
    log("provider_call", {
      role: "child-quota",
      action: "resumed-answer",
      prompt: excerpt(followUps.at(-1) ?? ""),
    });
    return fauxAssistantMessage(fauxText(CHILD_QUOTA_RESUMED_TEXT));
  }
  log("provider_call", { role: "child-quota", action: "quota-error" });
  return fauxAssistantMessage([], {
    stopReason: "error",
    errorMessage: `${QUOTA_MARKER}: scripted e2e quota failure`,
  });
}

function mainReply(facts: ReplyFacts): AssistantMessage {
  const newestInput = facts.newInputs.at(-1) ?? "";
  const quota = newestInput.includes(MAIN_SPAWN_QUOTA);
  if (quota || newestInput.includes(MAIN_SPAWN_SLEEP)) {
    log("provider_call", { role: "main", action: "spawn", script: quota ? "quota" : "sleep" });
    return fauxAssistantMessage(
      fauxToolCall("Agent", {
        subagent_type: "general-purpose",
        description: "e2e revival child",
        name: "e2e-child",
        prompt: `${quota ? CHILD_QUOTA : CHILD_SLEEP}: scripted e2e revival task.`,
        run_in_background: true,
        model: `${FAUX_PROVIDER}/${FAUX_MODEL}`,
      }),
    );
  }
  const last = facts.turns.at(-1);
  log("provider_call", {
    role: "main",
    action: "ack",
    lastRole: last?.role,
    prompt: excerpt(last === undefined ? "" : messageText(last)),
  });
  return fauxAssistantMessage(fauxText(MAIN_ACK_TEXT));
}

function scriptedReply(messages: readonly Message[]): AssistantMessage {
  const facts = replyFacts(messages);
  const mentions = (marker: string) => facts.userTexts.some((text) => text.includes(marker));
  const isMain = mentions(MAIN_SPAWN_SLEEP) || mentions(MAIN_SPAWN_QUOTA);
  if (!isMain && mentions(CHILD_SLEEP)) return sleepChildReply(facts);
  if (!isMain && mentions(CHILD_QUOTA)) return quotaChildReply(facts);
  return mainReply(facts);
}

function fakePolicy(owner: string, generation: number): UsageLimitPolicy {
  const closures = new Map<string, number>();
  return {
    owner,
    generation,
    preference: () => promiseFrom(() => "auto-resume"),
    classify: (input: UsageLimitClassifyInput): UsageLimitClassification | undefined => {
      if (!input.errorMessage.includes(QUOTA_MARKER)) return undefined;
      const resetAt = Date.now() + resetMs;
      log("policy_classify", { owner, resetAt });
      return {
        kind: "quota",
        provider: input.provider,
        modelId: input.modelId,
        resetAt,
        confidence: "parsed",
      };
    },
    corroborate: (classification: UsageLimitClassification): Promise<Corroboration> =>
      promiseFrom(() => {
        const ready = classification.resetAt !== undefined && Date.now() >= classification.resetAt;
        log("policy_corroborate", { owner, ready, resetAt: classification.resetAt });
        return { ready, classification, evidence: ready ? "capacity" : "confirmed" };
      }),
    pickFallback: () => undefined,
    closeProvider: (providerKey: string, accountId: string, untilMs: number) => {
      closures.set(`${providerKey}\u0000${accountId}`, untilMs);
    },
    isClosed: (providerKey: string, accountId: string, now: number = Date.now()) => {
      const until = closures.get(`${providerKey}\u0000${accountId}`);
      return until !== undefined && now < until;
    },
  };
}

function policyRegistry(): Map<RuntimeValue, RuntimeValue> {
  const existing: unknown = Object.getOwnPropertyDescriptor(
    globalThis,
    USAGE_LIMIT_POLICY_SYMBOL,
  )?.value;
  if (isRuntimeMap(existing)) return existing;
  const created = new Map<RuntimeValue, RuntimeValue>();
  Object.defineProperty(globalThis, USAGE_LIMIT_POLICY_SYMBOL, {
    value: created,
    configurable: true,
    writable: true,
  });
  return created;
}

let policyGeneration = 0;

const OBSERVED_EVENTS = [
  "subagents:created",
  "subagents:started",
  "subagents:completed",
  "subagents:failed",
  "subagents:stopped",
  "subagents:usage_limit",
];

export default function e2eRevivalExtension(pi: ExtensionAPI): void {
  const faux = createFauxCore({
    provider: FAUX_PROVIDER,
    api: `${FAUX_PROVIDER}-api`,
    models: [{ id: FAUX_MODEL, contextWindow: 200_000, maxTokens: 8_192 }],
  });
  faux.setResponses(
    Array.from(
      { length: 2_000 },
      () => (context: { messages: Message[] }) => scriptedReply(context.messages),
    ),
  );
  pi.registerProvider(FAUX_PROVIDER, {
    baseUrl: "http://127.0.0.1.invalid",
    apiKey: "e2e-inert",
    api: faux.api,
    authHeader: false,
    models: faux.models.map((model) => ({ ...model, name: model.id })),
    streamSimple: faux.streamSimple,
  });

  pi.registerCommand(RELOAD_COMMAND, {
    description: "e2e revival harness: reload the extension runtime",
    handler: async (_args, ctx) => {
      log("reload_command", {});
      await ctx.reload();
    },
  });

  for (const channel of OBSERVED_EVENTS) {
    pi.events.on(channel, (data) => {
      log("event", { channel, data: JSON.stringify(data) });
    });
  }

  let ownedSession: string | undefined;
  let ownedPolicy: UsageLimitPolicy | undefined;

  pi.on("session_start", (event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId();
    const policy = fakePolicy(sessionId, ++policyGeneration);
    policyRegistry().set(sessionId, policy);
    ownedSession = sessionId;
    ownedPolicy = policy;
    log("session_start", {
      reason: event.reason,
      sessionId,
      sessionFile: ctx.sessionManager.getSessionFile(),
    });
  });

  pi.on("session_shutdown", (event, ctx) => {
    log("session_shutdown", {
      reason: event.reason,
      sessionId: ctx.sessionManager.getSessionId(),
    });
    const registry = policyRegistry();
    if (ownedSession !== undefined && registry.get(ownedSession) === ownedPolicy) {
      registry.delete(ownedSession);
    }
    ownedSession = undefined;
    ownedPolicy = undefined;
  });
}
