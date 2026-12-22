import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { UserMessage } from "@earendil-works/pi-ai";
import type {
  BeforeAgentStartEventResult,
  ContextEventResult,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { RuntimeValue } from "../tools/runtime-values.ts";
import { arr, compile, obj, opt, str, unknown, type Static } from "@earendil-works/pi-schema";
import { consumeAgentNudge } from "../clients/agent-nudge.ts";
import type { ContextInjectionRecord } from "../clients/context-injection-history.ts";
import { finite, isFiniteNumber, isString, readObjectProperty } from "../clients/runtime-guards.ts";
import {
  consumeSessionStartGuidanceAsync,
  consumeTestFindingsAsync,
  consumeTurnEndFindingsAsync,
} from "../clients/runtime-context.ts";
import { BoundedLruCache } from "../clients/bounded-cache.ts";
import { isProjectExecutionAllowed } from "../clients/project-trust.ts";
import { classifyCurrentSessionEmission } from "../clients/session-lifecycle.ts";
import {
  logCacheUsage,
  observeCacheContext,
  observeCachePrefix,
} from "../clients/cache-observability.ts";
import type { ExtensionActivation } from "./activation.ts";
import { runInSessionOf } from "./session-scope.ts";
import { containStaleContext, dbg, getStableSessionId, snapshotSessionOwner } from "./shared.ts";

export const SESSION_GUIDANCE_CUSTOM_TYPE = "choco-pi-lsp:guidance";
export const CONTEXT_ADVISORY_CUSTOM_TYPE = "choco-pi-lsp:context";
export const INJECTED_ADVISORIES_CUSTOM_TYPE = "choco-pi-lsp:injected-advisories";

export const UNTRUSTED_PROJECT_NOTICE =
  "choco-pi-lsp: this project is not trusted, so its linters, formatters, tests and language servers are off. Built-in checks and ast-grep search still work.";

const trustNoticeSessions = new BoundedLruCache<string, true>(256);

type InjectedMessage = { role: string; content: unknown };

const InjectedAdvisoriesEntrySchema = obj(
  {
    index: finite(),
    base_length: finite(),
    base_hash: str(),
    messages: arr(obj({ role: str(), content: opt(unknown()) }, { open: true })),
  },
  { open: true },
);

export type InjectedAdvisoriesEntry = Static<typeof InjectedAdvisoriesEntrySchema>;

const isInjectedAdvisoriesEntry = compile(InjectedAdvisoriesEntrySchema).check;

export interface ContextHookContext {
  readonly cwd?: string;
  readonly isProjectTrusted?: () => boolean;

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
    "lensEnabled" | "contextInjectionEnabled" | "sessionToken"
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
  if (!isInjectedAdvisoriesEntry(data)) return undefined;
  return {
    index: data.index,
    baseLength: data.base_length,
    baseHash: data.base_hash,
    messages: data.messages.map((message) => ({ ...message, content: message.content })),
  };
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

function carriesTrustNotice(entry: SessionEntry): boolean {
  if (entry.type === "custom_message") {
    return isString(entry.content) && entry.content.includes(UNTRUSTED_PROJECT_NOTICE);
  }
  if (entry.type !== "custom" || entry.customType !== INJECTED_ADVISORIES_CUSTOM_TYPE) return false;
  const messages = parseInjectedRecord(entry)?.messages ?? [];
  return messages.some(({ content }) => content === UNTRUSTED_PROJECT_NOTICE);
}

function branchCarriesTrustNotice(ctx: ContextHookContext): boolean {
  try {
    return ctx.sessionManager?.getBranch?.().some(carriesTrustNotice) === true;
  } catch {
    return false;
  }
}

function consumeTrustNotice(ctx: ContextHookContext): ConsumedInjection {
  if (isProjectExecutionAllowed()) return undefined;
  const sessionId = getStableSessionId(ctx) ?? "";
  if (trustNoticeSessions.has(sessionId)) return undefined;
  trustNoticeSessions.set(sessionId, true);
  if (branchCarriesTrustNotice(ctx)) return undefined;
  return { messages: [{ role: "user", content: UNTRUSTED_PROJECT_NOTICE }] };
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
    pi.on("message_end", (event: RuntimeValue, ctx: RuntimeValue) => {
      if (!activationState.lensEnabled) return;
      try {
        const sessionId = getStableSessionId(ctx);
        runtime.runInSession(sessionId, () => {
          logCacheUsage(readObjectProperty(event, "message"), dbg, {
            sessionId,
            sessionRole: classifyCurrentSessionEmission(ctx, sessionId),
            turnIndex: runtime.turnIndex,
          });
        });
      } catch (err) {
        dbg(`message_end handler error: ${String(err)}`);
      }
    });
  } catch (err) {
    dbg(`message_end subscribe failed (older pi host?): ${String(err)}`);
  }
}

type InjectionSource =
  | "session-guidance"
  | "project-trust"
  | "turn-findings"
  | "test-findings"
  | "agent-nudge";

type ContextPlacement = "prepend" | "insert-before-final" | "append" | "none";

function isContextInjectionEnabled(activation: ContextHookActivation): boolean {
  const { activationState } = activation;
  return activationState.lensEnabled && activationState.contextInjectionEnabled;
}

function consumeSessionGuidance(
  activation: ContextHookActivation,
  cwd: string,
  guidanceAlreadyPresent: boolean,
) {
  return guidanceAlreadyPresent
    ? undefined
    : consumeSessionStartGuidanceAsync(activation.cacheManager, cwd);
}

type ConsumedInjection =
  | { readonly messages: ReadonlyArray<{ readonly role: string; readonly content: string }> }
  | undefined;

function beforeAgentStartResult(
  sessionGuidance: ConsumedInjection,
  advisories: ConsumedInjection[],
): BeforeAgentStartEventResult | undefined {
  const parts = [sessionGuidance, ...advisories]
    .flatMap((source) => source?.messages ?? [])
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
}

async function beforeAgentStartMessage(
  activation: ContextHookActivation,
  ctx: ContextHookContext,
): Promise<BeforeAgentStartEventResult | undefined> {
  const { cacheManager, runtime } = activation;
  const isOwner = snapshotSessionOwner(activation.activationState);
  const cwd = ctx.cwd ?? process.cwd();
  const guidanceAlreadyPresent = hasGuidanceInActiveEpoch(ctx);
  const sessionGuidance = await consumeSessionGuidance(activation, cwd, guidanceAlreadyPresent);
  if (!isOwner()) return undefined;
  const turnEndFindings = await consumeTurnEndFindingsAsync(cacheManager, cwd, runtime);
  if (!isOwner()) return undefined;
  const testFindings = await consumeTestFindingsAsync(cacheManager, cwd, runtime);
  if (!isOwner()) return undefined;
  const agentNudge = consumeAgentNudge(dbg);
  return beforeAgentStartResult(sessionGuidance, [
    consumeTrustNotice(ctx),
    turnEndFindings,
    testFindings,
    agentNudge,
  ]);
}

function stampMessages<Message extends object>(
  messages: readonly Message[] | undefined,
  timestamp: number,
): Array<Message & { timestamp: number }> {
  return (messages ?? []).map((message) => ({ ...message, timestamp }));
}

async function collectContextInjections(
  activation: ContextHookActivation,
  ctx: ContextHookContext,
  isOwner: () => boolean,
) {
  const { cacheManager, runtime } = activation;
  const cwd = ctx.cwd ?? process.cwd();
  const guidanceAlreadyPresent = hasGuidanceInActiveEpoch(ctx);
  const turnEndFindings = await consumeTurnEndFindingsAsync(cacheManager, cwd, runtime);
  if (!isOwner()) return undefined;
  const sessionGuidance = await consumeSessionGuidance(activation, cwd, guidanceAlreadyPresent);
  if (!isOwner()) return undefined;
  const testFindings = await consumeTestFindingsAsync(cacheManager, cwd, runtime);
  if (!isOwner()) return undefined;
  const agentNudge = consumeAgentNudge(dbg);
  const now = Date.now();
  return [
    {
      source: "session-guidance" as const,
      messages: stampMessages(sessionGuidance?.messages, now),
    },
    {
      source: "project-trust" as const,
      messages: stampMessages(consumeTrustNotice(ctx)?.messages, now),
    },
    { source: "turn-findings" as const, messages: stampMessages(turnEndFindings?.messages, now) },
    { source: "test-findings" as const, messages: stampMessages(testFindings?.messages, now) },
    { source: "agent-nudge" as const, messages: stampMessages(agentNudge?.messages, now) },
  ].filter((source) => source.messages.length > 0);
}

function persistRecordedInjection(
  activation: ContextHookActivation,
  sessionId: string | undefined,
) {
  const recorded = activation.contextInjectionHistory.takeRecorded(sessionId);
  if (!recorded) return;
  try {
    activation.pi.appendEntry(INJECTED_ADVISORIES_CUSTOM_TYPE, {
      index: recorded.index,
      base_length: recorded.baseLength,
      base_hash: recorded.baseHash,
      messages: recorded.messages,
    });
  } catch (err) {
    dbg(`injected advisory persist error: ${String(err)}`);
  }
}

function projectExistingMessages(
  activation: ContextHookActivation,
  ctx: ContextHookContext,
  sessionId: string | undefined,
  incomingMessages: AgentMessage[],
  enabled: boolean,
): AgentMessage[] {
  const history = activation.contextInjectionHistory;
  if (!enabled) {
    history.clear(sessionId);
    return incomingMessages;
  }
  if (!history.has(sessionId)) {
    history.restore(sessionId, incomingMessages, readInjectedRecords(ctx));
  }
  return history.applyProjected(sessionId, incomingMessages, [], toUserMessage);
}

interface ContextObserver {
  log(
    resultMessages: ReadonlyArray<AgentMessage>,
    placement: ContextPlacement,
    injectionSources: InjectionSource[],
    injectedMessages: ReadonlyArray<{ role: string; content: unknown }>,
  ): void;
  logUnchanged(): void;
}

function createContextObserver(
  activation: ContextHookActivation,
  ctx: ContextHookContext,
  sessionId: string | undefined,
  existingMessages: AgentMessage[],
  enabled: boolean,
): ContextObserver {
  const { runtime } = activation;
  const sessionRole = classifyCurrentSessionEmission(ctx, sessionId);
  const prefixObservation = observeCachePrefix(
    existingMessages,
    runtime.turnIndex,
    sessionId,
    sessionRole,
    dbg,
  );
  let telemetryLogged = false;
  const log: ContextObserver["log"] = (
    resultMessages,
    placement,
    injectionSources,
    injectedMessages,
  ) => {
    if (telemetryLogged) return;
    telemetryLogged = true;
    observeCacheContext({
      existingMessages,
      resultMessages,
      sessionId,
      sessionRole,
      turnIndex: runtime.turnIndex,
      injectionEnabled: enabled,
      injectionSources,
      injectedMessages,
      placement,
      prefixObservation,
      dbg,
    });
  };
  return {
    log,
    logUnchanged: () => {
      log(existingMessages, "none", [], []);
    },
  };
}

async function injectContextAdvisories(
  activation: ContextHookActivation,
  ctx: ContextHookContext,
  sessionId: string | undefined,
  incomingMessages: AgentMessage[],
  observer: ContextObserver,
): Promise<AgentMessage[] | undefined> {
  const isOwner = snapshotSessionOwner(activation.activationState);
  const sourceMessages = await collectContextInjections(activation, ctx, isOwner);
  if (!sourceMessages) return undefined;
  const injectedMessages = sourceMessages.flatMap((source) => source.messages);
  if (injectedMessages.length === 0) {
    observer.logUnchanged();
    return undefined;
  }
  const resultMessages = activation.contextInjectionHistory.applyProjected(
    sessionId,
    incomingMessages,
    injectedMessages,
    toUserMessage,
  );
  persistRecordedInjection(activation, sessionId);
  observer.log(
    resultMessages,
    incomingMessages.length === 0 ? "prepend" : "append",
    sourceMessages.map((source) => source.source),
    injectedMessages,
  );
  return resultMessages;
}

async function handleContextEvent(
  activation: ContextHookActivation,
  event: { messages?: AgentMessage[] },
  ctx: ContextHookContext,
): Promise<ContextEventResult | undefined> {
  const incomingMessages = event.messages ?? [];
  const sessionId = getStableSessionId(ctx);
  const enabled = isContextInjectionEnabled(activation);
  const existingMessages = projectExistingMessages(
    activation,
    ctx,
    sessionId,
    incomingMessages,
    enabled,
  );
  const observer = createContextObserver(activation, ctx, sessionId, existingMessages, enabled);
  const unchangedResult = () =>
    existingMessages === incomingMessages ? undefined : { messages: existingMessages };
  try {
    if (!enabled) {
      observer.logUnchanged();
      return undefined;
    }
    const injected = await injectContextAdvisories(
      activation,
      ctx,
      sessionId,
      incomingMessages,
      observer,
    );
    return injected ? { messages: injected } : unchangedResult();
  } catch (err) {
    observer.logUnchanged();
    dbg(`context event error: ${String(err)}`);
    return unchangedResult();
  }
}

export function registerContextHook(activation: ContextHookActivation): void {
  const { pi, runtime, contextInjectionHistory } = activation;
  pi.on("session_compact", (_event, ctx) => {
    contextInjectionHistory.clear(getStableSessionId(ctx));
  });

  pi.on("session_tree", (_event, ctx) => {
    contextInjectionHistory.clear(getStableSessionId(ctx));
  });

  pi.on("before_agent_start", async (_event, ctx) => {
    if (!isContextInjectionEnabled(activation)) return undefined;
    try {
      return await runInSessionOf(runtime, ctx, () => beforeAgentStartMessage(activation, ctx));
    } catch (err) {
      containStaleContext("before_agent_start", err);
      return undefined;
    }
  });

  pi.on("context", (event, ctx) =>
    runInSessionOf(runtime, ctx, () => handleContextEvent(activation, event, ctx)),
  );
}
