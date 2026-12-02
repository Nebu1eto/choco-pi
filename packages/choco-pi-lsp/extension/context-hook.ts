import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { UserMessage } from "@earendil-works/pi-ai";
import type {
  BeforeAgentStartEventResult,
  ContextEventResult,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { RuntimeValue } from "../tools/runtime-values.ts";
import { consumeAgentNudge } from "../clients/agent-nudge.ts";
import type { ContextInjectionRecord } from "../clients/context-injection-history.ts";
import { isFiniteNumber, isObjectRecord, isString } from "../clients/runtime-guards.ts";
import {
  consumeSessionStartGuidance,
  consumeTestFindings,
  consumeTurnEndFindings,
} from "../clients/runtime-context.ts";
import { classifyCurrentSessionEmission } from "../clients/session-lifecycle.ts";
import {
  logCacheUsage,
  observeCacheContext,
  observeCachePrefix,
} from "../clients/cache-observability.ts";
import type { ExtensionActivation } from "./activation.ts";
import { dbg, getStableSessionId } from "./shared.ts";

export const SESSION_GUIDANCE_CUSTOM_TYPE = "choco-pi-lsp:guidance";
export const CONTEXT_ADVISORY_CUSTOM_TYPE = "choco-pi-lsp:context";
export const INJECTED_ADVISORIES_CUSTOM_TYPE = "choco-pi-lsp:injected-advisories";

type InjectedMessage = { role: string; content: unknown };

export interface InjectedAdvisoriesEntry {
  readonly index: number;
  readonly base_length: number;
  readonly base_hash: string;
  readonly messages: ReadonlyArray<InjectedMessage>;
}

export interface ContextHookContext {
  readonly cwd?: string;
  readonly sessionManager?: {
    readonly getSessionId?: () => string;
    readonly getBranch?: () => ReadonlyArray<SessionEntry>;
  };
}

export interface ContextHookPi {
  appendEntry(customType: string, data: InjectedAdvisoriesEntry): void;
  on(
    event: "session_compact",
    handler: (event: { type: "session_compact" }, ctx: ContextHookContext) => void,
  ): () => void;
  on(
    event: "session_tree",
    handler: (event: { type: "session_tree" }, ctx: ContextHookContext) => void,
  ): () => void;
  on(
    event: "before_agent_start",
    handler: (
      event: { type: "before_agent_start" },
      ctx: ContextHookContext,
    ) => BeforeAgentStartEventResult | undefined | Promise<BeforeAgentStartEventResult | undefined>,
  ): () => void;
  on(
    event: "context",
    handler: (
      event: { type: "context"; messages?: AgentMessage[] },
      ctx: ContextHookContext,
    ) => ContextEventResult | undefined | Promise<ContextEventResult | undefined>,
  ): () => void;
}

export interface ContextHookActivation {
  readonly pi: ContextHookPi;
  readonly runtime: ExtensionActivation["runtime"];
  readonly contextInjectionHistory: ExtensionActivation["contextInjectionHistory"];
  readonly cacheManager: ExtensionActivation["cacheManager"];
  readonly activationState: Pick<
    ExtensionActivation["activationState"],
    "lensEnabled" | "contextInjectionEnabled"
  >;
}

function hasGuidanceInActiveEpoch(ctx: ContextHookContext): boolean {
  let branch: ReadonlyArray<SessionEntry> | undefined;
  try {
    branch = ctx.sessionManager?.getBranch?.();
  } catch {
    return false;
  }
  if (!branch || branch.length === 0) return false;
  let startIndex = 0;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry?.type === "compaction") {
      const keptId = entry.firstKeptEntryId;
      if (keptId.length > 0) {
        const keptIndex = branch.findIndex((candidate) => candidate.id === keptId);
        startIndex = keptIndex >= 0 ? keptIndex : i;
      } else {
        startIndex = i;
      }
      break;
    }
  }
  for (let i = startIndex; i < branch.length; i++) {
    const entry = branch[i];
    if (entry?.type === "custom_message" && entry.customType === SESSION_GUIDANCE_CUSTOM_TYPE) {
      return true;
    }
  }
  return false;
}

function parseInjectedRecord(
  entry: Extract<SessionEntry, { type: "custom" }>,
): ContextInjectionRecord<InjectedMessage> | undefined {
  const data = entry.data;
  if (!isObjectRecord(data)) return undefined;
  const { index, base_length: baseLength, base_hash: baseHash, messages } = data;
  if (
    !isFiniteNumber(index) ||
    !isFiniteNumber(baseLength) ||
    !isString(baseHash) ||
    !Array.isArray(messages)
  ) {
    return undefined;
  }
  const candidates: readonly unknown[] = messages;
  const parsed: InjectedMessage[] = [];
  for (const candidate of candidates) {
    if (!isObjectRecord(candidate)) return undefined;
    const role = candidate.role;
    if (!isString(role)) return undefined;
    parsed.push({ ...candidate, role, content: candidate.content });
  }
  return { index, baseLength, baseHash, messages: parsed };
}

function readInjectedRecords(ctx: ContextHookContext): ContextInjectionRecord<InjectedMessage>[] {
  let branch: ReadonlyArray<SessionEntry> | undefined;
  try {
    branch = ctx.sessionManager?.getBranch?.();
  } catch {
    return [];
  }
  if (!branch) return [];
  let startIndex = 0;
  for (let i = branch.length - 1; i >= 0; i--) {
    const type = branch[i]?.type;
    if (type === "compaction" || type === "branch_summary") {
      startIndex = i + 1;
      break;
    }
  }
  const records: ContextInjectionRecord<InjectedMessage>[] = [];
  for (let i = startIndex; i < branch.length; i++) {
    const entry = branch[i];
    if (entry?.type !== "custom" || entry.customType !== INJECTED_ADVISORIES_CUSTOM_TYPE) continue;
    const record = parseInjectedRecord(entry);
    if (record) records.push(record);
  }
  return records;
}

function toUserMessage(message: {
  role: string;
  content: unknown;
  timestamp?: unknown;
}): AgentMessage | undefined {
  if (message.role !== "user" || !isString(message.content)) return undefined;
  const userMessage: UserMessage = {
    role: "user",
    content: message.content,
    timestamp: isFiniteNumber(message.timestamp) ? message.timestamp : Date.now(),
  };
  return userMessage;
}

export function registerCacheUsageHook(activation: ExtensionActivation): void {
  const { pi, runtime, activationState } = activation;
  try {
    // SAFETY: The asserted members mirror the installed Pi host event and extension APIs; optional members are guarded before invocation.
    (pi as any).on?.("message_end", (event: RuntimeValue, ctx: RuntimeValue) => {
      if (!activationState.lensEnabled) return;
      try {
        const sessionId = getStableSessionId(ctx);
        // SAFETY: The asserted members mirror the installed Pi host event and extension APIs; optional members are guarded before invocation.
        logCacheUsage((event as { message?: unknown })?.message, dbg, {
          sessionId,
          sessionRole: classifyCurrentSessionEmission(ctx, sessionId),
          turnIndex: runtime.turnIndex,
        });
      } catch (err) {
        dbg(`message_end handler error: ${err}`);
      }
    });
  } catch (err) {
    dbg(`message_end subscribe failed (older pi host?): ${err}`);
  }
}

export function registerContextHook(activation: ContextHookActivation): void {
  const { pi, runtime, contextInjectionHistory, cacheManager, activationState } = activation;
  pi.on("session_compact", (_event, ctx) => {
    contextInjectionHistory.clear(getStableSessionId(ctx));
  });

  pi.on("session_tree", (_event, ctx) => {
    contextInjectionHistory.clear(getStableSessionId(ctx));
  });

  pi.on("before_agent_start", async (_event, ctx) => {
    const effectiveInjectionEnabled =
      activationState.lensEnabled && activationState.contextInjectionEnabled;
    if (!effectiveInjectionEnabled) return undefined;
    try {
      const cwd = ctx.cwd ?? process.cwd();
      const guidanceAlreadyPresent = hasGuidanceInActiveEpoch(ctx);
      const sessionGuidance = guidanceAlreadyPresent
        ? undefined
        : consumeSessionStartGuidance(cacheManager, cwd);
      const turnEndFindings = consumeTurnEndFindings(cacheManager, cwd, runtime);
      const testFindings = consumeTestFindings(cacheManager, cwd, runtime);
      const agentNudge = consumeAgentNudge(dbg);
      const parts = [
        ...(sessionGuidance?.messages ?? []),
        ...(turnEndFindings?.messages ?? []),
        ...(testFindings?.messages ?? []),
        ...(agentNudge?.messages ?? []),
      ]
        .map((message) => message.content)
        .filter((content) => content.length > 0);
      if (parts.length === 0) return undefined;
      const customType =
        (sessionGuidance?.messages.length ?? 0) > 0
          ? SESSION_GUIDANCE_CUSTOM_TYPE
          : CONTEXT_ADVISORY_CUSTOM_TYPE;
      return {
        message: {
          customType,
          content: parts.join("\n\n"),
          display: false,
        },
      };
    } catch (err) {
      dbg(`before_agent_start error: ${err}`);
      return undefined;
    }
  });

  pi.on("context", async (event, ctx) => {
    const incomingMessages = event.messages ?? [];
    const prefixSessionId = getStableSessionId(ctx);
    const effectiveInjectionEnabled =
      activationState.lensEnabled && activationState.contextInjectionEnabled;
    if (!effectiveInjectionEnabled) contextInjectionHistory.clear(prefixSessionId);
    if (effectiveInjectionEnabled && !contextInjectionHistory.has(prefixSessionId)) {
      contextInjectionHistory.restore(prefixSessionId, incomingMessages, readInjectedRecords(ctx));
    }
    const existingMessages = effectiveInjectionEnabled
      ? contextInjectionHistory.applyProjected(prefixSessionId, incomingMessages, [], toUserMessage)
      : incomingMessages;
    const sessionRole = classifyCurrentSessionEmission(ctx, prefixSessionId);
    const prefixObservation = observeCachePrefix(
      existingMessages,
      runtime.turnIndex,
      prefixSessionId,
      sessionRole,
      dbg,
    );
    let telemetryLogged = false;
    const logContextObservation = (
      resultMessages: ReadonlyArray<AgentMessage>,
      placement: "prepend" | "insert-before-final" | "append" | "none",
      injectionSources: Array<
        "session-guidance" | "turn-findings" | "test-findings" | "agent-nudge"
      >,
      injectedMessages: ReadonlyArray<{ role: string; content: unknown }>,
    ) => {
      if (telemetryLogged) return;
      telemetryLogged = true;
      observeCacheContext({
        existingMessages,
        resultMessages,
        sessionId: prefixSessionId,
        sessionRole,
        turnIndex: runtime.turnIndex,
        injectionEnabled: effectiveInjectionEnabled,
        injectionSources,
        injectedMessages,
        placement,
        prefixObservation,
        dbg,
      });
    };
    try {
      const cwd = ctx.cwd ?? process.cwd();

      if (!effectiveInjectionEnabled) {
        logContextObservation(existingMessages, "none", [], []);
        return undefined;
      }

      const guidanceAlreadyPresent = hasGuidanceInActiveEpoch(ctx);
      const turnEndFindings = consumeTurnEndFindings(cacheManager, cwd, runtime);
      const sessionGuidance = guidanceAlreadyPresent
        ? undefined
        : consumeSessionStartGuidance(cacheManager, cwd);
      const testFindings = consumeTestFindings(cacheManager, cwd, runtime);
      const agentNudge = consumeAgentNudge(dbg);
      const now = Date.now();
      const sourceMessages = [
        {
          source: "session-guidance" as const,
          messages: (sessionGuidance?.messages ?? []).map((message) => ({
            ...message,
            timestamp: now,
          })),
        },
        {
          source: "turn-findings" as const,
          messages: (turnEndFindings?.messages ?? []).map((message) => ({
            ...message,
            timestamp: now,
          })),
        },
        {
          source: "test-findings" as const,
          messages: (testFindings?.messages ?? []).map((message) => ({
            ...message,
            timestamp: now,
          })),
        },
        {
          source: "agent-nudge" as const,
          messages: (agentNudge?.messages ?? []).map((message) => ({
            ...message,
            timestamp: now,
          })),
        },
      ].filter((source) => source.messages.length > 0);
      const injectedMessages = sourceMessages.flatMap((source) => source.messages);
      const injectionSources = sourceMessages.map((source) => source.source);
      if (injectedMessages.length === 0) {
        logContextObservation(existingMessages, "none", [], []);
        return existingMessages === incomingMessages ? undefined : { messages: existingMessages };
      }

      const resultMessages = contextInjectionHistory.applyProjected(
        prefixSessionId,
        incomingMessages,
        injectedMessages,
        toUserMessage,
      );
      const recorded = contextInjectionHistory.takeRecorded(prefixSessionId);
      if (recorded) {
        try {
          pi.appendEntry(INJECTED_ADVISORIES_CUSTOM_TYPE, {
            index: recorded.index,
            base_length: recorded.baseLength,
            base_hash: recorded.baseHash,
            messages: recorded.messages,
          });
        } catch (err) {
          dbg(`injected advisory persist error: ${err}`);
        }
      }
      logContextObservation(
        resultMessages,
        incomingMessages.length === 0 ? "prepend" : "append",
        injectionSources,
        injectedMessages,
      );
      return { messages: resultMessages };
    } catch (err) {
      if (!telemetryLogged) logContextObservation(existingMessages, "none", [], []);
      dbg(`context event error: ${err}`);
      return existingMessages === incomingMessages ? undefined : { messages: existingMessages };
    }
  });
}
