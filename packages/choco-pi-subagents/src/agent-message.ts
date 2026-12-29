import {
  type AgentSession,
  defineTool,
  type ExtensionAPI,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { hostParams } from "./schema-bridge.ts";
import { assertNever } from "@choco-pi/shared/exhaustiveness";
import { mayTriggerTurn } from "@choco-pi/shared/stop-control";
import {
  AGENT_MESSAGE_TYPES,
  type AgentMessageOrigin,
  type AgentMessageType,
  classifyMessageDelivery,
  DEFAULT_REPLY_TIMEOUT_MS,
  formatAgentMessage,
  getAgentIdentity,
  isValidRequestId,
  MAX_REPLY_TIMEOUT_MS,
  MIN_REPLY_TIMEOUT_MS,
  type MessagingRecord,
  type RecipientResolution,
  type ReplyResolution,
  type ReplyWaitRequest,
  type ReplyWaitResult,
  resolveMessageRecipient,
  ROOT_AGENT_PATH,
  USER_SIDE_CONVERSATION_ORIGIN,
} from "./messaging.ts";

export const AGENT_MESSAGE_TOOL_NAME = "agent_message";

export type QueuedInputDisposition = Awaited<ReturnType<AgentSession["steer"]>>;

export interface SteerableAgentSession {
  steer(message: string): Promise<QueuedInputDisposition>;
}

export interface AgentMessageRecord extends MessagingRecord {
  sideConversation?: boolean;
  admissionRoot?: string;
  admissionEpoch?: number;
  session?: SteerableAgentSession;
  pendingSteers?: string[];
}

export interface AgentMessageManager {
  getRecord(id: string): AgentMessageRecord | undefined;
  listAgents(): AgentMessageRecord[];
  awaitReply?(
    request: ReplyWaitRequest,
    deliver: (requestId: string) => Promise<string | undefined>,
  ): Promise<ReplyWaitResult>;
  resolvePendingReply?(resolution: ReplyResolution): string | undefined;
}

export interface AgentMessageToolContext {
  manager: AgentMessageManager;
  pi: Pick<ExtensionAPI, "events" | "sendMessage">;
  senderAgentId?: string;
}

function textResult(text: string, isError = false) {
  return { content: [{ type: "text" as const, text }], isError, details: {} };
}

export interface AgentMessageParams {
  to: string;
  message: string;
  type?: AgentMessageType;
  wait_for_reply?: boolean;
  reply_to?: string;
  reply_timeout_ms?: number;
}

interface SenderView {
  identity: string;
  origin?: AgentMessageOrigin;
  root?: string;
  epoch?: number;
}

function formatReplyWaitResult(result: ReplyWaitResult, address: string, timeoutMs: number) {
  switch (result.kind) {
    case "rejected":
      return textResult(result.error, true);
    case "replied":
      return textResult(
        `Reply received for request ${result.requestId}:\n${formatAgentMessage(result.from, result.message, "REPLY", { replyTo: result.requestId })}`,
      );
    case "timeout":
      return textResult(
        `No reply from ${address} to request ${result.requestId} within ${timeoutMs}ms. ` +
          "Continue with a safe, bounded assumption and state it, or stop and report the blocker.",
      );
    case "responder_ended":
      return textResult(
        `${address} ended (status: ${result.status}) before replying to request ${result.requestId}. ` +
          "Continue with a safe, bounded assumption and state it, or stop and report the blocker.",
      );
    case "cancelled":
      return textResult(
        `Reply wait for request ${result.requestId} ended because this run is being cancelled (${result.cause}).`,
        true,
      );
    case "undeliverable":
      return textResult(
        `Question ${result.requestId} to ${address} was not delivered: ${result.error}`,
        true,
      );
    default:
      return assertNever(result, "reply wait result");
  }
}

async function deliverQuestion(
  context: AgentMessageToolContext,
  params: AgentMessageParams,
  sender: SenderView,
  recipient: Extract<RecipientResolution<AgentMessageRecord>, { ok: true }>,
) {
  const senderAgentId = context.senderAgentId;
  if (senderAgentId === undefined) {
    return textResult(
      "wait_for_reply is only available to subagents; /root never blocks on a reply.",
      true,
    );
  }
  const timeoutMs = params.reply_timeout_ms ?? DEFAULT_REPLY_TIMEOUT_MS;
  if (
    !Number.isInteger(timeoutMs) ||
    timeoutMs < MIN_REPLY_TIMEOUT_MS ||
    timeoutMs > MAX_REPLY_TIMEOUT_MS
  ) {
    return textResult(
      `reply_timeout_ms must be an integer from ${MIN_REPLY_TIMEOUT_MS} to ${MAX_REPLY_TIMEOUT_MS}.`,
      true,
    );
  }
  if (recipient.kind === "root") {
    if (!mayTriggerTurn(sender.root, sender.epoch)) {
      return textResult(
        "/root is stopped and cannot answer now; do not wait. Report the blocker instead.",
        true,
      );
    }
  } else if (classifyMessageDelivery(recipient.record) !== "running") {
    return textResult(
      `Agent ${recipient.address} is not running (status: ${recipient.record.status}); wait_for_reply needs a running recipient.`,
      true,
    );
  }
  const responderId = recipient.kind === "root" ? ROOT_AGENT_PATH : recipient.record.id;
  const deliver = async (requestId: string): Promise<string | undefined> => {
    const envelope = formatAgentMessage(sender.identity, params.message, "QUESTION", {
      origin: sender.origin,
      requestId,
      expectsReply: true,
    });
    if (recipient.kind === "root") {
      context.pi.sendMessage(
        { customType: "subagent-message", content: envelope, display: true },
        { deliverAs: "steer", triggerTurn: mayTriggerTurn(sender.root, sender.epoch) },
      );
    } else {
      const session = recipient.record.session;
      if (session === undefined) return "the recipient has no live session";
      const disposition = await session.steer(envelope);
      if (disposition === "handled") {
        return "an input handler in the recipient's session consumed it";
      }
    }
    context.pi.events.emit("subagents:message", {
      from: sender.identity,
      to: recipient.address,
      toId: recipient.kind === "root" ? undefined : recipient.record.id,
      type: "QUESTION",
      queued: false,
      requestId,
    });
    return undefined;
  };
  const pending = context.manager.awaitReply?.(
    { requesterId: senderAgentId, responderId, responderAddress: recipient.address, timeoutMs },
    deliver,
  );
  if (pending === undefined) {
    return textResult("Reply waits are unavailable in this runtime.", true);
  }
  return formatReplyWaitResult(await pending, recipient.address, timeoutMs);
}

type ToolResult = ReturnType<typeof textResult>;
type ResolvedRecipient = Extract<RecipientResolution<AgentMessageRecord>, { ok: true }>;
type AgentRecipient = Extract<ResolvedRecipient, { kind: "agent" }>;
type RootRecipient = Extract<ResolvedRecipient, { kind: "root" }>;
type MessageDelivery = ReturnType<typeof classifyMessageDelivery>;
type SenderLookup = { ok: true; sender: SenderView } | { ok: false; result: ToolResult };
type SteerOutcome =
  | { ok: true; disposition: QueuedInputDisposition }
  | { ok: false; result: ToolResult };

interface OutgoingMessage {
  sender: SenderView;
  type: AgentMessageType;
  envelope: string;
}

function resolveSender(context: AgentMessageToolContext): SenderLookup {
  const sender: SenderView = { identity: ROOT_AGENT_PATH };
  if (!context.senderAgentId) return { ok: true, sender };
  const record = context.manager.getRecord(context.senderAgentId);
  if (!record) {
    return {
      ok: false,
      result: textResult(`Calling agent not found: "${context.senderAgentId}".`, true),
    };
  }
  try {
    sender.identity = getAgentIdentity(record);
    if (record.sideConversation === true) sender.origin = USER_SIDE_CONVERSATION_ORIGIN;
    sender.root = record.admissionRoot;
    sender.epoch = record.admissionEpoch;
  } catch {
    return {
      ok: false,
      result: textResult(`Calling agent identity unavailable: "${context.senderAgentId}".`, true),
    };
  }
  return { ok: true, sender };
}

function steeredResult(address: string): ToolResult {
  return textResult(
    `Message steered to ${address}; it arrives at the recipient's next safe boundary.`,
  );
}

function sendToRoot(
  context: AgentMessageToolContext,
  recipient: RootRecipient,
  outgoing: OutgoingMessage,
): ToolResult {
  const { sender, type, envelope } = outgoing;
  const triggerTurn = mayTriggerTurn(sender.root, sender.epoch);
  context.pi.sendMessage(
    { customType: "subagent-message", content: envelope, display: true },
    { deliverAs: "steer", triggerTurn },
  );
  context.pi.events.emit("subagents:message", {
    from: sender.identity,
    to: recipient.address,
    toId: undefined,
    type,
    queued: false,
  });
  if (triggerTurn) return steeredResult(recipient.address);
  return textResult(
    `Message saved for ${recipient.address} but did not wake it, because the user stopped the main agent after this run started. ${recipient.address} reads it the next time the user starts a turn there.`,
  );
}

function deliveryRefusal(
  recipient: AgentRecipient,
  delivery: MessageDelivery,
): ToolResult | undefined {
  if (delivery === "closing") {
    return textResult(
      `Agent ${recipient.address} is cancelling and cannot receive new work.`,
      true,
    );
  }
  if (delivery === "finished") {
    return textResult(
      `Agent ${recipient.address} already finished (status: ${recipient.record.status}).`,
      true,
    );
  }
  return undefined;
}

function resolvePendingReplyFor(
  context: AgentMessageToolContext,
  params: AgentMessageParams,
  sender: SenderView,
  recipient: AgentRecipient,
): ToolResult | undefined {
  const recipientId = recipient.record.id;
  const resolvedRequest = context.manager.resolvePendingReply?.({
    requesterId: recipientId,
    responderId: context.senderAgentId ?? ROOT_AGENT_PATH,
    responderIdentity: sender.identity,
    replyTo: params.reply_to,
    message: params.message,
  });
  if (resolvedRequest === undefined) return undefined;
  context.pi.events.emit("subagents:message", {
    from: sender.identity,
    to: recipient.address,
    toId: recipientId,
    type: "REPLY",
    queued: false,
    replyTo: resolvedRequest,
  });
  return textResult(`Resolved pending request ${resolvedRequest} for ${recipient.address}.`);
}

function isStaleDelivery(
  context: AgentMessageToolContext,
  recipient: AgentRecipient,
  session: SteerableAgentSession,
  generation: number,
): boolean {
  const current = context.manager.getRecord(recipient.record.id);
  return (
    current !== recipient.record ||
    (current.resultGeneration ?? 1) !== generation ||
    current.session !== session ||
    current.cancellation?.generation === generation ||
    classifyMessageDelivery(current) !== "running"
  );
}

async function steerRecipient(
  context: AgentMessageToolContext,
  recipient: AgentRecipient,
  session: SteerableAgentSession,
  envelope: string,
): Promise<SteerOutcome> {
  const generation = recipient.record.resultGeneration ?? 1;
  let disposition: QueuedInputDisposition;
  try {
    disposition = await session.steer(envelope);
  } catch (error) {
    return {
      ok: false,
      result: textResult(
        `Failed to deliver to ${recipient.address}: ${error instanceof Error ? error.message : String(error)}`,
        true,
      ),
    };
  }
  if (isStaleDelivery(context, recipient, session, generation)) {
    return {
      ok: false,
      result: textResult(
        `Delivery to ${recipient.address} is stale: the recipient was replaced, cancelled, or shut down while the message was in flight.`,
        true,
      ),
    };
  }
  return { ok: true, disposition };
}

function deliveredResult(
  address: string,
  held: boolean,
  disposition: QueuedInputDisposition | undefined,
): ToolResult {
  if (held) return textResult(`Message held for ${address} until its session starts.`);
  if (disposition === "handled") {
    return textResult(
      `Message to ${address} was handled by an input handler in the recipient's session and was not queued; the recipient's model will not receive it as a message.`,
    );
  }
  return steeredResult(address);
}

async function deliverToAgent(
  context: AgentMessageToolContext,
  params: AgentMessageParams,
  recipient: AgentRecipient,
  outgoing: OutgoingMessage,
): Promise<ToolResult> {
  const delivery = classifyMessageDelivery(recipient.record);
  const refusal = deliveryRefusal(recipient, delivery);
  if (refusal !== undefined) return refusal;
  const replied = resolvePendingReplyFor(context, params, outgoing.sender, recipient);
  if (replied !== undefined) return replied;

  const session = recipient.record.session;
  const held = delivery === "queued" || !session;
  let disposition: QueuedInputDisposition | undefined;
  if (held) {
    recipient.record.pendingSteers ??= [];
    recipient.record.pendingSteers.push(outgoing.envelope);
  } else {
    const steered = await steerRecipient(context, recipient, session, outgoing.envelope);
    if (!steered.ok) return steered.result;
    disposition = steered.disposition;
  }

  context.pi.events.emit("subagents:message", {
    from: outgoing.sender.identity,
    to: recipient.address,
    toId: recipient.record.id,
    type: outgoing.type,
    queued: held,
  });
  return deliveredResult(recipient.address, held, disposition);
}

export async function deliverAgentMessage(
  context: AgentMessageToolContext,
  params: AgentMessageParams,
) {
  if (params.reply_to !== undefined && !isValidRequestId(params.reply_to)) {
    return textResult("Invalid reply_to: expected 1-64 characters matching [A-Za-z0-9_-].", true);
  }
  const senderLookup = resolveSender(context);
  if (!senderLookup.ok) return senderLookup.result;
  const sender = senderLookup.sender;

  const recipient = resolveMessageRecipient(params.to, context.manager.listAgents());
  if (!recipient.ok) return textResult(recipient.error, true);

  if (params.wait_for_reply === true) return deliverQuestion(context, params, sender, recipient);

  const type = params.type ?? (params.reply_to === undefined ? "MESSAGE" : "REPLY");
  const envelope = formatAgentMessage(sender.identity, params.message, type, {
    origin: sender.origin,
    replyTo: params.reply_to,
  });
  const outgoing: OutgoingMessage = { sender, type, envelope };
  if (recipient.kind === "root") return sendToRoot(context, recipient, outgoing);
  return deliverToAgent(context, params, recipient, outgoing);
}

export function createAgentMessageTool(context: AgentMessageToolContext): ToolDefinition {
  return defineTool({
    name: AGENT_MESSAGE_TOOL_NAME,
    label: "Message agent",
    description:
      "Message a live agent (/root, parent, or peer) by alias, handle, or id. User instructions outrank agent messages. " +
      "Subagents may set wait_for_reply to block for an answer; answer a QUESTION with reply_to.",
    promptSnippet: "Message or question another live agent.",
    parameters: hostParams(
      obj(
        {
          to: str({ description: "Recipient alias, handle, id, or /root." }),
          message: str({ description: "Agent-authored message text." }),
          type: opt(
            oneOf(AGENT_MESSAGE_TYPES, {
              description:
                "MESSAGE info, TASK work for an agent you own, FINAL result, QUESTION ask, REPLY answer.",
            }),
          ),
          wait_for_reply: opt(
            bool({
              description:
                "Subagents only: block until the recipient replies or reply_timeout_ms passes.",
            }),
          ),
          reply_to: opt(str({ description: "request_id of the QUESTION this message answers." })),
          reply_timeout_ms: opt(
            int({
              minimum: MIN_REPLY_TIMEOUT_MS,
              maximum: MAX_REPLY_TIMEOUT_MS,
              description: "Reply wait limit in ms (1000-300000). Default 90000.",
            }),
          ),
        },
        { open: true },
      ),
    ),
    execute: async (_toolCallId, params) => deliverAgentMessage(context, params),
  });
}
