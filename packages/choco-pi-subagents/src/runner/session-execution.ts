import type {
  AgentSession,
  AgentSessionEvent,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { getChildCompactionBridge } from "../child-compaction-bridge.ts";
import { trackSessionCompaction } from "../compaction-activity.ts";
import type { SubagentType } from "../types.ts";
import {
  buildEffectivePrompt,
  type PreparedChildSession,
  type RunOptions,
  type RunResult,
  type ToolActivity,
} from "./loader-setup.ts";
import {
  assistantUsage,
  type AssistantUsage,
  collectResponseText,
  finalTurnError,
  getLastAssistantText,
} from "./result-collection.ts";
import {
  forwardAbortSignal,
  installRunnerTurnLimit,
  normalizeMaxTurns,
  resolveAgentMaxTurns,
} from "./turn-limit.ts";

type ActivityListeners = Pick<RunOptions, "onToolActivity" | "onAssistantUsage" | "onCompaction">;

type ResponseCollector = ReturnType<typeof collectResponseText>;

type RunnerTurnLimit = ReturnType<typeof installRunnerTurnLimit>;

function forwardSessionActivity(event: AgentSessionEvent, listeners: ActivityListeners): void {
  if (event.type === "tool_execution_start") {
    listeners.onToolActivity?.({ type: "start", toolName: event.toolName });
  }
  if (event.type === "tool_execution_end") {
    listeners.onToolActivity?.({ type: "end", toolName: event.toolName });
  }
  if (event.type === "message_end" && event.message.role === "assistant") {
    const usage = assistantUsage(event.message);
    if (usage) listeners.onAssistantUsage?.(usage);
  }
  if (event.type === "compaction_end" && !event.aborted && event.result) {
    listeners.onCompaction?.({ reason: event.reason, tokensBefore: event.result.tokensBefore });
  }
}

function streamTextDeltas(options: RunOptions): (event: AgentSessionEvent) => void {
  let currentMessageText = "";
  return (event) => {
    if (event.type === "message_start") {
      currentMessageText = "";
    }
    if (event.type !== "message_update" || event.assistantMessageEvent.type !== "text_delta") {
      return;
    }
    currentMessageText += event.assistantMessageEvent.delta;
    options.onTextDelta?.(event.assistantMessageEvent.delta, currentMessageText);
  };
}

function composeChildPrompt(
  ctx: ExtensionContext,
  prompt: string,
  options: RunOptions,
  { scratchNotice, runtimeContext }: PreparedChildSession,
): string {
  const effectivePrompt = buildEffectivePrompt(ctx, prompt, options);
  const promptParts: string[] = [];
  if (!options.resumeSessionFile && runtimeContext) promptParts.push(runtimeContext);
  if (scratchNotice) promptParts.push(scratchNotice);
  promptParts.push(effectivePrompt);
  return promptParts.join("\n\n");
}

function collectedText(collector: ResponseCollector, session: AgentSession, startLen: number) {
  return collector.getText().trim() || getLastAssistantText(session, startLen);
}

export async function executeChildSession(
  ctx: ExtensionContext,
  type: SubagentType,
  prompt: string,
  options: RunOptions,
  prepared: PreparedChildSession,
): Promise<RunResult> {
  const { session, childCompaction } = prepared;
  const maxTurns = resolveAgentMaxTurns(type, options.maxTurns);

  const turnLimit = installRunnerTurnLimit(session, {
    maxTurns,
    signal: options.signal,
    onTurnEnd: options.onTurnEnd,
    onFinishAttempt: options.onFinishAttempt,
  });
  const onTextEvent = streamTextDeltas(options);
  const unsubEvents = session.subscribe((event: AgentSessionEvent) => {
    onTextEvent(event);
    forwardSessionActivity(event, options);
  });

  const collector = collectResponseText(session);
  const cleanupAbort = forwardAbortSignal(session, options.signal);

  const promptWithNotice = composeChildPrompt(ctx, prompt, options, prepared);

  const startLen = session.messages.length;
  const stopChildAdoptions = childCompaction?.onAdoption((info) => options.onCompaction?.(info));
  const stopCompactionTracking = trackSessionCompaction(session);
  try {
    if (!options.signal?.aborted) await session.prompt(promptWithNotice);
    await turnLimit.settleCorrections();
  } finally {
    turnLimit.unsubscribe();
    unsubEvents();
    collector.unsubscribe();
    cleanupAbort();
    stopChildAdoptions?.();
    stopCompactionTracking();
    childCompaction?.settle({
      canceled: options.signal?.aborted === true,
      timedOut: turnLimit.getAborted(),
    });
  }

  return {
    responseText: collectedText(collector, session, startLen),
    session,
    aborted: turnLimit.getAborted(),
    steered: turnLimit.getSteered(),
    failure: turnLimit.getFailure() ?? finalTurnError(session, startLen),
  };
}

export interface ResumeResult {
  text: string;
  failure?: string;
  aborted?: boolean;
  steered?: boolean;
}

interface ResumeAgentOptions {
  onFinishAttempt?: RunOptions["onFinishAttempt"];
  maxTurns?: number;
  onToolActivity?: (activity: ToolActivity) => void;
  onAssistantUsage?: (usage: AssistantUsage) => void;
  onCompaction?: (info: {
    reason: "manual" | "threshold" | "overflow";
    tokensBefore: number;
  }) => void;
  signal?: AbortSignal;
}

function installResumeTurnLimit(
  session: AgentSession,
  options: ResumeAgentOptions,
): RunnerTurnLimit | undefined {
  const maxTurns = normalizeMaxTurns(options.maxTurns);
  if (maxTurns === undefined && options.onFinishAttempt === undefined) return undefined;
  return installRunnerTurnLimit(session, {
    maxTurns,
    signal: options.signal,
    onFinishAttempt: options.onFinishAttempt,
  });
}

function subscribeResumeActivity(session: AgentSession, options: ResumeAgentOptions): () => void {
  if (!options.onToolActivity && !options.onAssistantUsage && !options.onCompaction) {
    return () => {};
  }
  return session.subscribe((event: AgentSessionEvent) => {
    forwardSessionActivity(event, options);
  });
}

async function promptResumedSession(
  session: AgentSession,
  prompt: string,
  signal: AbortSignal | undefined,
  childCompaction: ReturnType<typeof getChildCompactionBridge>,
): Promise<void> {
  if (!signal?.aborted && session.isCompacting) await session.waitForIdle();
  if (!signal?.aborted) await childCompaction?.reattach();
  if (!signal?.aborted && session.isCompacting) await session.waitForIdle();
  if (!signal?.aborted) await session.prompt(prompt);
}

function resumeResultOf(
  session: AgentSession,
  startLen: number,
  collector: ResponseCollector,
  turnLimit: RunnerTurnLimit | undefined,
): ResumeResult {
  const result: ResumeResult = {
    text: collectedText(collector, session, startLen),
    failure: turnLimit?.getFailure() ?? finalTurnError(session, startLen),
  };
  if (turnLimit) {
    result.aborted = turnLimit.getAborted();
    result.steered = turnLimit.getSteered();
  }
  return result;
}

export async function resumeAgent(
  session: AgentSession,
  prompt: string,
  options: ResumeAgentOptions = {},
): Promise<ResumeResult> {
  const startLen = session.messages.length;
  const turnLimit = installResumeTurnLimit(session, options);
  const collector = collectResponseText(session);
  const cleanupAbort = forwardAbortSignal(session, options.signal);
  const unsubEvents = subscribeResumeActivity(session, options);
  const childCompaction = getChildCompactionBridge(session);
  const stopChildAdoptions = childCompaction?.onAdoption((info) => options.onCompaction?.(info));
  const stopCompactionTracking = trackSessionCompaction(session);

  try {
    await promptResumedSession(session, prompt, options.signal, childCompaction);
    await turnLimit?.settleCorrections();
  } finally {
    turnLimit?.unsubscribe();
    collector.unsubscribe();
    unsubEvents();
    cleanupAbort();
    stopChildAdoptions?.();
    stopCompactionTracking();
    childCompaction?.settle({
      canceled: options.signal?.aborted === true,
      timedOut: turnLimit?.getAborted() === true,
    });
  }

  return resumeResultOf(session, startLen, collector, turnLimit);
}

export async function steerAgent(session: AgentSession, message: string): Promise<void> {
  await session.steer(message);
}
