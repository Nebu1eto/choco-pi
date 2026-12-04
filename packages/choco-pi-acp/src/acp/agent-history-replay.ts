import type { PiMessages } from "../pi-rpc/protocol.ts";
import type { PiAcpSession } from "./session.ts";
import {
  bashCommand,
  bashExitCode,
  bashResultText,
  bashTerminalContent,
  bashTerminalExitMeta,
  bashTerminalInfoMeta,
  bashTerminalOutputMeta,
  isBashTool,
} from "./translate/bash.ts";
import { normalizePiAssistantText, normalizePiMessageText } from "./translate/pi-messages.ts";
import { toolResultToText } from "./translate/pi-tools.ts";

type PiMessage = PiMessages["messages"][number];
type PiToolResultEntry = Extract<PiMessage, { role: "toolResult" }>;

type ReplayedToolCall = {
  readonly toolName: string;
  readonly toolCallId: string;
  readonly isError: boolean;
};

export async function replayPiMessages(
  session: PiAcpSession,
  messages: PiMessages["messages"],
  cwd: string,
): Promise<void> {
  for (const m of messages) {
    if (m.role === "user") {
      await replayText(session, "user_message_chunk", normalizePiMessageText(m.content));
    } else if (m.role === "assistant") {
      await replayText(session, "agent_message_chunk", normalizePiAssistantText(m.content));
    } else if (m.role === "toolResult") {
      await replayToolResult(session, m, cwd);
    }
  }
}

async function replayText(
  session: PiAcpSession,
  sessionUpdate: "user_message_chunk" | "agent_message_chunk",
  text: string,
): Promise<void> {
  if (!text) return;
  await session.sendUpdate({ sessionUpdate, content: { type: "text", text } });
}

async function replayToolResult(
  session: PiAcpSession,
  m: PiToolResultEntry,
  cwd: string,
): Promise<void> {
  const call: ReplayedToolCall = {
    toolName: m.toolName ?? "tool",
    toolCallId: m.toolCallId ?? crypto.randomUUID(),
    isError: Boolean(m.isError),
  };
  if (isBashTool(call.toolName)) {
    await replayBashResult(session, m, call, cwd);
    return;
  }

  await session.sendUpdate({
    sessionUpdate: "tool_call",
    toolCallId: call.toolCallId,
    title: call.toolName,
    kind: replayedToolKind(call.toolName),
    status: "in_progress",
    rawInput: null,
    rawOutput: m,
  });

  const text = toolResultToText(m);
  await session.sendUpdate({
    sessionUpdate: "tool_call_update",
    toolCallId: call.toolCallId,
    status: call.isError ? "failed" : "completed",
    content: text ? [{ type: "content", content: { type: "text", text } }] : null,
    rawOutput: m,
  });
}

function replayedToolKind(toolName: string): "read" | "edit" | "other" {
  if (toolName === "read") return "read";
  if (toolName === "write" || toolName === "edit") return "edit";
  return "other";
}

async function replayBashResult(
  session: PiAcpSession,
  m: PiToolResultEntry,
  { toolName, toolCallId, isError }: ReplayedToolCall,
  cwd: string,
): Promise<void> {
  const text = bashResultText(m);
  const terminalExitMetadata = bashTerminalExitMeta(toolCallId, bashExitCode(m, isError));
  const updateMetadata = text
    ? Object.assign(bashTerminalOutputMeta(toolCallId, text), terminalExitMetadata)
    : terminalExitMetadata;
  await session.sendUpdate({
    sessionUpdate: "tool_call",
    toolCallId,
    title: bashCommand(m) ?? toolName,
    kind: "execute",
    status: "in_progress",
    content: bashTerminalContent(toolCallId),
    _meta: bashTerminalInfoMeta(toolCallId, cwd),
  });

  await session.sendUpdate({
    sessionUpdate: "tool_call_update",
    toolCallId,
    status: isError ? "failed" : "completed",
    _meta: updateMetadata,
  });
}
