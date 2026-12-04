import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AvailableCommand, PromptResponse } from "@agentclientprotocol/sdk/unstable";
import { errorMessage } from "../boundary.ts";
import { findPiChangelog, pathExists } from "./agent-pi-version.ts";
import { missingPiCapability } from "./agent-rpc.ts";
import { parseCommandArgs } from "./slash-commands.ts";
import type { SlashInvocation } from "./pi-commands.ts";
import type { PiAcpSession } from "./session.ts";
import type { PiRpcProcessLike } from "../pi-rpc/process.ts";
import type { PiCompactResult, PiSessionStats, PiState } from "../pi-rpc/protocol.ts";

export function builtinAvailableCommands(): AvailableCommand[] {
  return [
    {
      name: "compact",
      description: "Manually compact the session context",
      input: { hint: "optional custom instructions" },
    },
    {
      name: "autocompact",
      description: "Toggle automatic context compaction",
      input: { hint: "on|off|toggle" },
    },
    {
      name: "export",
      description: "Export session to an HTML file in the session cwd",
    },
    {
      name: "session",
      description: "Show session stats (messages, tokens, cost, session file)",
    },
    {
      name: "name",
      description: "Set session display name",
      input: { hint: "<name>" },
    },
    {
      name: "steering",
      description:
        "Get/set pi steering message delivery mode (how queued steering messages are delivered)",
      input: { hint: "(no args to show) all | one-at-a-time" },
    },
    {
      name: "follow-up",
      description:
        "Get/set pi follow-up message delivery mode (how queued follow-up messages are delivered)",
      input: { hint: "(no args to show) all | one-at-a-time" },
    },
    {
      name: "changelog",
      description: "Show pi changelog",
    },
  ];
}

export type BuiltinCommandContext = {
  readonly piCommand: string | undefined;
  assertCurrent(): void;
};

type BuiltinCommandRequest = {
  readonly session: PiAcpSession;
  readonly args: string[];
  readonly context: BuiltinCommandContext;
};

type BuiltinCommandHandler = (request: BuiltinCommandRequest) => Promise<PromptResponse>;

type DeliveryMode = "all" | "one-at-a-time";

type DeliveryModeCommand = {
  readonly label: string;
  readonly usage: string;
  readonly readMode: (state: PiState) => string | undefined;
  readonly writeMode: (proc: PiRpcProcessLike, mode: DeliveryMode) => Promise<void>;
};

const STEERING_MODE_COMMAND: DeliveryModeCommand = {
  label: "Steering mode",
  usage: "Usage: /steering all | /steering one-at-a-time",
  readMode: (state) => state.steeringMode,
  writeMode: (proc, mode) => {
    if (!proc.setSteeringMode) throw missingPiCapability("set_steering_mode");
    return proc.setSteeringMode(mode);
  },
};

const FOLLOW_UP_MODE_COMMAND: DeliveryModeCommand = {
  label: "Follow-up mode",
  usage: "Usage: /follow-up all | /follow-up one-at-a-time",
  readMode: (state) => state.followUpMode,
  writeMode: (proc, mode) => {
    if (!proc.setFollowUpMode) throw missingPiCapability("set_follow_up_mode");
    return proc.setFollowUpMode(mode);
  },
};

const AUTO_COMPACTION_ON: ReadonlySet<string> = new Set(["on", "true", "enable", "enabled"]);
const AUTO_COMPACTION_OFF: ReadonlySet<string> = new Set(["off", "false", "disable", "disabled"]);
const MAX_CHANGELOG_CHARS = 20_000;

const BUILTIN_COMMAND_HANDLERS: ReadonlyMap<string, BuiltinCommandHandler> = new Map([
  ["compact", compactSession],
  ["session", showSessionStats],
  ["name", renameSession],
  ["steering", (request) => runDeliveryModeCommand(request, STEERING_MODE_COMMAND)],
  ["follow-up", (request) => runDeliveryModeCommand(request, FOLLOW_UP_MODE_COMMAND)],
  ["changelog", showChangelog],
  ["export", exportSessionHtml],
  ["autocompact", setAutoCompaction],
]);

export async function runBuiltinCommand(
  session: PiAcpSession,
  invocation: SlashInvocation,
  context: BuiltinCommandContext,
): Promise<PromptResponse | undefined> {
  const trimmed = invocation.text;
  const space = trimmed.indexOf(" ");
  const argsString = space === -1 ? "" : trimmed.slice(space + 1);
  const args = parseCommandArgs(argsString);
  const handler = BUILTIN_COMMAND_HANDLERS.get(invocation.name);
  if (!handler) return undefined;
  return handler({ session, args, context });
}

async function replyWithText(session: PiAcpSession, text: string): Promise<PromptResponse> {
  await session.sendUpdate({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text },
  });
  return { stopReason: "end_turn" };
}

async function compactSession({ session, args }: BuiltinCommandRequest): Promise<PromptResponse> {
  const customInstructions = args.join(" ").trim() || undefined;
  if (!session.proc.compact) throw missingPiCapability("compact");
  const result = await session.proc.compact(customInstructions);
  return replyWithText(session, compactionReport(result, customInstructions));
}

function compactionReport(result: PiCompactResult, customInstructions: string | undefined): string {
  const tokensBefore = result.tokensBefore ?? null;
  const summary = result.summary ?? null;
  const headerLines = [
    `Compaction completed.${customInstructions ? " (custom instructions applied)" : ""}`,
    tokensBefore !== null ? `Tokens before: ${tokensBefore}` : null,
  ].filter(Boolean);
  return headerLines.join("\n") + (summary ? `\n\n${summary}` : "");
}

async function showSessionStats({ session }: BuiltinCommandRequest): Promise<PromptResponse> {
  if (!session.proc.getSessionStats) throw missingPiCapability("get_session_stats");
  const stats = await session.proc.getSessionStats();
  return replyWithText(session, sessionStatsReport(stats));
}

function sessionStatsReport(stats: PiSessionStats): string {
  const lines: string[] = [];
  if (stats.sessionId) lines.push(`Session: ${stats.sessionId}`);
  if (stats.sessionFile) lines.push(`Session file: ${stats.sessionFile}`);
  if (stats.totalMessages !== undefined) lines.push(`Messages: ${stats.totalMessages}`);
  if (stats.cost !== undefined) lines.push(`Cost: ${stats.cost}`);
  const tokens = tokenUsageLine(stats.tokens);
  if (tokens) lines.push(tokens);
  return lines.length ? lines.join("\n") : `Session stats:\n${JSON.stringify(stats, null, 2)}`;
}

function tokenUsageLine(tokens: PiSessionStats["tokens"]): string | undefined {
  if (!tokens) return undefined;
  const parts: string[] = [];
  if (tokens.input !== undefined) parts.push(`in ${tokens.input}`);
  if (tokens.output !== undefined) parts.push(`out ${tokens.output}`);
  if (tokens.cacheRead !== undefined) parts.push(`cache read ${tokens.cacheRead}`);
  if (tokens.cacheWrite !== undefined) parts.push(`cache write ${tokens.cacheWrite}`);
  if (tokens.total !== undefined) parts.push(`total ${tokens.total}`);
  return parts.length ? `Tokens: ${parts.join(", ")}` : undefined;
}

async function renameSession({ session, args }: BuiltinCommandRequest): Promise<PromptResponse> {
  const name = args.join(" ").trim();
  if (!name) return replyWithText(session, "Usage: /name <name>");
  const failure = await trySetSessionName(session, name);
  if (failure !== undefined) return replyWithText(session, failure);
  await session.sendUpdate({
    sessionUpdate: "session_info_update",
    title: name,
    updatedAt: new Date().toISOString(),
  });
  return replyWithText(session, `Session name set: ${name}`);
}

async function trySetSessionName(session: PiAcpSession, name: string): Promise<string | undefined> {
  try {
    if (!session.proc.setSessionName) throw missingPiCapability("set_session_name");
    await session.proc.setSessionName(name);
    return undefined;
  } catch (error) {
    const msg = errorMessage(error);
    const hint = /set_session_name/i.test(msg)
      ? " This requires a newer pi version that supports `set_session_name` in RPC mode."
      : "";
    return `Failed to set session name: ${msg}${hint}`;
  }
}

async function runDeliveryModeCommand(
  { session, args }: BuiltinCommandRequest,
  command: DeliveryModeCommand,
): Promise<PromptResponse> {
  const modeRaw = (args[0] ?? "").toLowerCase();
  if (!session.proc.getState) throw missingPiCapability("get_state");
  const state = await session.proc.getState();
  const current = command.readMode(state) ?? "";
  if (!modeRaw) return replyWithText(session, `${command.label}: ${current || "unknown"}`);
  if (modeRaw !== "all" && modeRaw !== "one-at-a-time") {
    return replyWithText(session, command.usage);
  }
  await command.writeMode(session.proc, modeRaw);
  return replyWithText(session, `${command.label} set to: ${modeRaw}`);
}

async function showChangelog({ session, context }: BuiltinCommandRequest): Promise<PromptResponse> {
  const changelogPath = await findPiChangelog(context.piCommand);
  context.assertCurrent();
  if (!changelogPath) {
    return replyWithText(session, "Changelog not found (couldn't locate pi installation).");
  }
  let text: string;
  try {
    text = await readFile(changelogPath, "utf-8");
  } catch (error) {
    context.assertCurrent();
    return replyWithText(session, `Failed to read changelog: ${errorMessage(error)}`);
  }
  context.assertCurrent();
  if (text.length > MAX_CHANGELOG_CHARS) {
    text = text.slice(0, MAX_CHANGELOG_CHARS) + "\n\n...(truncated)...";
  }
  return replyWithText(session, text);
}

async function exportSessionHtml({ session }: BuiltinCommandRequest): Promise<PromptResponse> {
  if (!session.proc.getState) throw missingPiCapability("get_state");
  const state = await session.proc.getState();
  const unavailable = await replyIfNothingToExport(session, state);
  if (unavailable) return unavailable;

  const safeSessionId = session.sessionId.replace(/[^a-zA-Z0-9_-]/g, "_");
  const outputPath = join(session.cwd, `pi-session-${safeSessionId}.html`);
  const exported = await requestHtmlExport(session, outputPath);
  if ("failure" in exported) return replyWithText(session, exported.failure);
  if (!exported.path)
    return replyWithText(session, "Export failed: no output path returned by pi.");

  await session.sendUpdate({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "Session exported: " },
  });
  await session.sendUpdate({
    sessionUpdate: "agent_message_chunk",
    content: {
      type: "resource_link",
      name: `pi-session-${safeSessionId}.html`,
      uri: `file://${exported.path}`,
      mimeType: "text/html",
      title: "Session exported",
    },
  });
  return { stopReason: "end_turn" };
}

async function replyIfNothingToExport(
  session: PiAcpSession,
  state: PiState,
): Promise<PromptResponse | undefined> {
  const sessionFile = state.sessionFile ?? null;
  const messageCount = state.messageCount ?? 0;
  if (!sessionFile || messageCount === 0 || !(await pathExists(sessionFile))) {
    return replyWithText(
      session,
      "Nothing to export yet (no session messages). Send a prompt first.",
    );
  }
  try {
    const raw = await readFile(sessionFile, "utf-8");
    if (raw.trim().length > 0) return undefined;
    return await replyWithText(
      session,
      "Nothing to export yet (empty session file). Send a prompt first.",
    );
  } catch {
    return replyWithText(
      session,
      "Couldn't read session file for export. Try sending a prompt first.",
    );
  }
}

type HtmlExportOutcome = { readonly path: string } | { readonly failure: string };

async function requestHtmlExport(
  session: PiAcpSession,
  outputPath: string,
): Promise<HtmlExportOutcome> {
  try {
    if (!session.proc.exportHtml) throw missingPiCapability("export_html");
    const result = await session.proc.exportHtml(outputPath);
    return { path: result.path };
  } catch (error) {
    return { failure: `Export failed: ${errorMessage(error)}` };
  }
}

async function setAutoCompaction({
  session,
  args,
}: BuiltinCommandRequest): Promise<PromptResponse> {
  const mode = (args[0] ?? "toggle").toLowerCase();
  const enabled = explicitAutoCompaction(mode) ?? (await toggledAutoCompaction(session));
  if (!session.proc.setAutoCompaction) throw missingPiCapability("set_auto_compaction");
  await session.proc.setAutoCompaction(enabled);
  return replyWithText(session, `Auto-compaction ${enabled ? "enabled" : "disabled"}.`);
}

function explicitAutoCompaction(mode: string): boolean | undefined {
  if (AUTO_COMPACTION_ON.has(mode)) return true;
  if (AUTO_COMPACTION_OFF.has(mode)) return false;
  return undefined;
}

async function toggledAutoCompaction(session: PiAcpSession): Promise<boolean> {
  if (!session.proc.getState) throw missingPiCapability("get_state");
  const state = await session.proc.getState();
  return !state.autoCompactionEnabled;
}
