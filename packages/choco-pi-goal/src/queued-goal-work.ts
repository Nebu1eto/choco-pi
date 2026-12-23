import { compile, lit, obj } from "@earendil-works/pi-schema";

import { isString } from "@choco-pi/shared/value-guards";
import { continuationGoalIdFromPrompt, supersededContinuationMessage } from "./prompts.ts";
import {
  isActiveGoalQueuedDetails,
  type QueuedGoalContextCarrier,
  type QueuedGoalContextInput,
  type QueuedGoalCustomMessage,
  type QueuedGoalTextPart,
  type QueuedGoalUserMessage,
  type QueuedGoalWorkSourceMessage,
  toQueuedGoalContextCarrier,
  toQueuedGoalWorkSource,
  userContentFromUnknown,
} from "./queued-goal-messages.ts";
import { CUSTOM_ENTRY_TYPE, type GoalStatus, type ThreadGoal } from "./types.ts";

const isSupersededDetails = compile(
  obj({ kind: lit("superseded_continuation") }, { open: true }),
).check;

interface SupersededContinuationDetails {
  kind: "superseded_continuation";
  goalId: string;
}

interface StaleContinuationDetails {
  kind: "stale_continuation";
  goalId: string;
  currentGoalId: string | null;
  currentStatus: GoalStatus | null;
}

interface SupersededQueuedGoalCustomMessage extends QueuedGoalCustomMessage {
  content: string;
  display: false;
  details: SupersededContinuationDetails;
}

interface SupersededQueuedGoalUserMessage extends QueuedGoalUserMessage {
  content: QueuedGoalTextPart[];
}

interface StaleQueuedGoalCustomMessage extends QueuedGoalCustomMessage {
  content: string;
  display: false;
  details: StaleContinuationDetails;
}

interface StaleQueuedGoalUserMessage extends QueuedGoalUserMessage {
  content: QueuedGoalTextPart[];
}

type RewrittenQueuedGoalWorkMessage =
  | SupersededQueuedGoalCustomMessage
  | SupersededQueuedGoalUserMessage
  | StaleQueuedGoalCustomMessage
  | StaleQueuedGoalUserMessage;

type ProviderContextRewrite<TMessage extends QueuedGoalContextInput> = TMessage &
  RewrittenQueuedGoalWorkMessage;

interface QueuedGoalRewriteResult<TMessage extends QueuedGoalContextInput> {
  messages: TMessage[];
  changed: boolean;
}

function mergeProviderContextMessage<TMessage extends QueuedGoalContextInput>(
  original: TMessage,
  rewritten: RewrittenQueuedGoalWorkMessage,
): ProviderContextRewrite<TMessage> {
  return {
    ...original,
    ...rewritten,
  };
}

function isSupersededContinuationDetails(details: QueuedGoalContextInput["details"]): boolean {
  return isSupersededDetails(details);
}

function textContentFromMessageContent(content: QueuedGoalContextInput["content"]): string | null {
  if (isString(content)) {
    return content;
  }

  const parts = userContentFromUnknown(content);
  if (parts.length === 0) {
    return null;
  }

  return parts.map((part) => part.text).join("\n");
}

function continuationGoalIdFromMessageContent(
  content: QueuedGoalContextInput["content"],
): string | null {
  const text = textContentFromMessageContent(content);
  return text === null ? null : continuationGoalIdFromPrompt(text);
}

function staleGoalContinuationMessage(
  queuedGoalId: string,
  currentGoal: ThreadGoal | null,
  endsTurn: boolean,
): string {
  const currentState = currentGoal
    ? `Current goal id: ${currentGoal.goalId}; current status: ${currentGoal.status}.`
    : "There is no current goal.";
  return [
    "A queued hidden goal continuation was stale and has been cancelled before running.",
    `Queued goal id: ${queuedGoalId}.`,
    currentState,
    endsTurn
      ? 'Nothing else was sent for this turn, and anything queued behind it arrives on its own. Do not work, call tools, or mention this cancellation to the user. Reply only with "Ready." and stop.'
      : "Ignore only this stale hidden bookkeeping message; do not perform work for the queued goal id above or mention this cancellation to the user.",
  ].join("\n");
}

export function extensionQueuedGoalWorkMessageId(message: QueuedGoalContextInput): string | null {
  if (message.role !== "custom" || message.customType !== CUSTOM_ENTRY_TYPE) {
    return null;
  }

  if (isSupersededContinuationDetails(message.details)) {
    return null;
  }

  if (isActiveGoalQueuedDetails(message.details)) {
    return message.details.goalId;
  }

  return continuationGoalIdFromMessageContent(message.content);
}

function queuedGoalWorkMessageId(message: QueuedGoalContextInput): string | null {
  if (message.role === "user") {
    return continuationGoalIdFromMessageContent(message.content);
  }

  return extensionQueuedGoalWorkMessageId(message);
}

function supersededContinuationContextMessage(
  message: QueuedGoalWorkSourceMessage,
  goalId: string,
): SupersededQueuedGoalCustomMessage | SupersededQueuedGoalUserMessage {
  const content = supersededContinuationMessage(goalId);

  if (message.role === "custom") {
    return {
      ...message,
      content,
      display: false,
      details: {
        kind: "superseded_continuation" as const,
        goalId,
      },
    };
  }

  const userContent: QueuedGoalTextPart[] = [{ type: "text", text: content }];
  return {
    ...message,
    content: userContent,
  };
}

function dedupeActiveGoalContinuations<TMessage extends QueuedGoalContextInput>(
  messages: readonly TMessage[],
  goal: ThreadGoal,
  resolveQueuedGoalWorkMessageId: (message: QueuedGoalContextInput) => string | null,
): QueuedGoalRewriteResult<TMessage> {
  const activeGoalId = goal.goalId;
  const indices: number[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message) {
      continue;
    }
    const queuedGoalId = resolveQueuedGoalWorkMessageId(message);
    if (queuedGoalId === activeGoalId) {
      indices.push(index);
    }
  }

  const latestIndex = indices.at(-1);
  if (latestIndex === undefined) {
    return { messages: [...messages], changed: false };
  }

  let changed = false;
  const nextMessages = [...messages];

  for (const index of indices.slice(0, -1)) {
    const message = nextMessages[index];
    if (!message) {
      continue;
    }
    const carrier = toQueuedGoalContextCarrier(message);
    if (!carrier) {
      continue;
    }
    const source = toQueuedGoalWorkSource(carrier);
    if (!source) {
      continue;
    }
    const rewritten = supersededContinuationContextMessage(source, activeGoalId);
    nextMessages[index] = mergeProviderContextMessage(message, rewritten);
    changed = true;
  }

  return { messages: nextMessages, changed };
}

function staleGoalContinuationContextMessage(
  message: QueuedGoalWorkSourceMessage,
  queuedGoalId: string,
  currentGoal: ThreadGoal | null,
  endsTurn: boolean,
): StaleQueuedGoalCustomMessage | StaleQueuedGoalUserMessage {
  const content = staleGoalContinuationMessage(queuedGoalId, currentGoal, endsTurn);
  const staleDetails = {
    kind: "stale_continuation" as const,
    goalId: queuedGoalId,
    currentGoalId: currentGoal?.goalId ?? null,
    currentStatus: currentGoal?.status ?? null,
  };

  if (message.role === "custom") {
    return {
      ...message,
      content,
      display: false,
      details: staleDetails,
    };
  }

  return {
    ...message,
    content: [{ type: "text", text: content }],
  };
}

function rewriteStaleQueuedGoalContextMessage(
  message: QueuedGoalContextCarrier,
  queuedGoalId: string,
  currentGoal: ThreadGoal | null,
  endsTurn: boolean,
): StaleQueuedGoalCustomMessage | StaleQueuedGoalUserMessage | null {
  const source = toQueuedGoalWorkSource(message);
  if (!source) {
    return null;
  }
  return staleGoalContinuationContextMessage(source, queuedGoalId, currentGoal, endsTurn);
}

function staleOnlyTurnStart(
  messages: readonly QueuedGoalContextInput[],
  isStale: (message: QueuedGoalContextInput) => boolean,
): number {
  const start = messages.findLastIndex((message) => message.role === "assistant") + 1;
  const staleOnly = messages
    .slice(start)
    .every((message) => message.role === "system" || isStale(message));
  return staleOnly ? start : messages.length;
}

export function applyQueuedGoalProviderContextRewrites<TMessage extends QueuedGoalContextInput>(
  messages: readonly TMessage[],
  options: {
    goal: ThreadGoal | null;
    resolveStaleQueuedGoalWorkMessageId: (message: QueuedGoalContextInput) => string | null;
    resolveActiveContinuationQueuedGoalWorkMessageId: (
      message: QueuedGoalContextInput,
    ) => string | null;
  },
): QueuedGoalRewriteResult<TMessage> {
  let changed = false;
  const staleGoalId = (message: QueuedGoalContextInput): string | null => {
    const queuedGoalId = options.resolveStaleQueuedGoalWorkMessageId(message);
    const isActive = options.goal?.goalId === queuedGoalId && options.goal?.status === "active";
    return isActive ? null : queuedGoalId;
  };
  const quietFrom = staleOnlyTurnStart(messages, (message) => staleGoalId(message) !== null);
  let nextMessages: TMessage[] = messages.map((message, index) => {
    const queuedGoalId = staleGoalId(message);
    if (queuedGoalId === null) {
      return message;
    }

    const carrier = toQueuedGoalContextCarrier(message);
    if (!carrier) {
      return message;
    }

    const rewritten = rewriteStaleQueuedGoalContextMessage(
      carrier,
      queuedGoalId,
      options.goal,
      index >= quietFrom,
    );
    if (!rewritten) {
      return message;
    }

    changed = true;
    return mergeProviderContextMessage(message, rewritten);
  });

  if (options.goal?.status === "active") {
    const deduped = dedupeActiveGoalContinuations(
      nextMessages,
      options.goal,
      options.resolveActiveContinuationQueuedGoalWorkMessageId,
    );
    if (deduped.changed) {
      changed = true;
      nextMessages = deduped.messages;
    }
  }

  return { messages: nextMessages, changed };
}

export function extensionQueuedGoalWorkMessageIdForRuntime(
  message: QueuedGoalContextInput,
  resolveContinuationGoalIdFromPrompt: (prompt: string) => string | null,
): string | null {
  if (message.role === "user") {
    const text = textContentFromMessageContent(message.content);
    return text === null ? null : resolveContinuationGoalIdFromPrompt(text);
  }

  return queuedGoalWorkMessageId(message);
}

export function agentEndMessagesIncludeQueuedGoalWork(
  messages: readonly QueuedGoalContextInput[],
): boolean {
  return messages.some((message) => queuedGoalWorkMessageId(message) !== null);
}

export function pendingStaleQueuedGoalWorkIdsFromMessages(
  messages: readonly QueuedGoalContextInput[],
  staleQueuedGoalWorkAgentEndGoalIds: ReadonlySet<string>,
): string[] {
  const goalIds: string[] = [];
  for (const message of messages) {
    const queuedGoalId = queuedGoalWorkMessageId(message);
    if (queuedGoalId !== null && staleQueuedGoalWorkAgentEndGoalIds.has(queuedGoalId)) {
      goalIds.push(queuedGoalId);
    }
  }
  return goalIds;
}
