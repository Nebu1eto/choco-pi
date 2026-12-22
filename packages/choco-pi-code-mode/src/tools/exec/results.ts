import type { ExecSessionSnapshot, UnifiedExecResult } from "./session-manager.ts";
import {
  consumeOutput,
  formatDroppedOutputNotice,
  generateChunkId,
  peekOutputSince,
  peekUnconsumedOutput,
  truncateOutput,
  type ExecOutputSessionState,
} from "./output.ts";

export const EARLIER_OUTPUT_OMITTED_NOTICE = "[Earlier completed output omitted]\n";
const UNREAD_OUTPUT_DROPPED_NOTICE =
  "[The unread output of this finished command was dropped to limit memory use]\n";
const RETURNED_OUTPUT_DROPPED_NOTICE =
  "[The output of this finished command was already returned and is no longer kept]\n";

export interface ExecResultSessionState extends ExecOutputSessionState {
  id: number;
  command: string;
  exitCode: number | null | undefined;
  startedAt: number;
  updatedAt: number;
  terminating: boolean;
  droppedChunks?: number | undefined;
  droppedChunksReported?: number | undefined;
}

export interface CompletedResult {
  result: UnifiedExecResult;
  notice: string;
  delivered: boolean;
}

export interface RetiredResult {
  exitCode: number | undefined;
  notice: string;
  originalTokenCount: number | undefined;
}

export function retireResult({ result, notice, delivered }: CompletedResult): RetiredResult {
  const hadOutput = result.output !== "" || notice !== "";
  const dropped = delivered ? RETURNED_OUTPUT_DROPPED_NOTICE : UNREAD_OUTPUT_DROPPED_NOTICE;
  return {
    exitCode: result.exit_code,
    notice: hadOutput ? dropped : "",
    originalTokenCount: result.original_token_count,
  };
}

export function makeRetiredResult(retired: RetiredResult): UnifiedExecResult {
  const result: UnifiedExecResult = {
    chunk_id: generateChunkId(),
    wall_time_seconds: 0,
    output: retired.notice,
    exit_code: retired.exitCode,
  };
  if (retired.originalTokenCount !== undefined) {
    result.original_token_count = retired.originalTokenCount;
  }
  return result;
}

function unreportedDropNotice(session: ExecResultSessionState): string {
  const unreported = (session.droppedChunks ?? 0) - (session.droppedChunksReported ?? 0);
  return unreported > 0 ? formatDroppedOutputNotice(unreported).trimStart() : "";
}

function fromSnapshot(
  session: ExecResultSessionState,
  waitMs: number,
  snapshot: { output: string; original_token_count?: number | undefined },
  consume = false,
): UnifiedExecResult {
  const output = unreportedDropNotice(session) + snapshot.output;
  if (consume) session.droppedChunksReported = session.droppedChunks;
  return resultWithOutput(session, waitMs, output, snapshot.original_token_count);
}

function resultWithOutput(
  session: ExecResultSessionState,
  waitMs: number,
  output: string,
  originalTokenCount: number | undefined,
): UnifiedExecResult {
  const result: UnifiedExecResult = {
    chunk_id: generateChunkId(),
    wall_time_seconds: waitMs / 1000,
    output,
  };
  if (originalTokenCount !== undefined) result.original_token_count = originalTokenCount;
  if (session.exitCode === undefined || session.exitCode === null) result.session_id = session.id;
  else result.exit_code = session.exitCode;
  return result;
}

export function makeExecResult<TSession extends ExecResultSessionState>(
  session: TSession,
  waitMs: number,
  maxOutputTokens: number | undefined,
  exposeSession: (session: TSession) => void,
  deleteSessionIfDrained: (sessionId: number) => void,
): UnifiedExecResult {
  const consumed = consumeOutput(session, maxOutputTokens);
  const result = fromSnapshot(session, waitMs, consumed, true);
  if (session.exitCode === undefined || session.exitCode === null) {
    exposeSession(session);
  } else if (session.emittedOffset === session.bufferStartOffset + session.buffer.length) {
    deleteSessionIfDrained(session.id);
  }
  return result;
}

export function snapshotSession(
  session: ExecResultSessionState,
  maxOutputChars = 8_000,
): ExecSessionSnapshot {
  return {
    id: session.id,
    command: session.command,
    running: session.exitCode === undefined || session.exitCode === null,
    exitCode: session.exitCode ?? undefined,
    startedAt: session.startedAt,
    updatedAt: session.updatedAt,
    outputTail: session.buffer.slice(-maxOutputChars),
    terminating: session.terminating,
  };
}

export function makeCompactedResult(
  session: ExecResultSessionState,
  maxOutputTokens: number,
): CompletedResult {
  const unread = peekUnconsumedOutput(session, maxOutputTokens);
  const unreadChars = session.bufferStartOffset + session.buffer.length - session.emittedOffset;
  const omission = unread.output.length < unreadChars ? EARLIER_OUTPUT_OMITTED_NOTICE : "";
  return {
    result: resultWithOutput(session, 0, unread.output, unread.original_token_count),
    notice: unreportedDropNotice(session) + omission,
    delivered: false,
  };
}

export function makeSnapshotResult(
  session: ExecResultSessionState,
  waitMs: number,
  maxOutputTokens?: number,
  unconsumedOnly = false,
): UnifiedExecResult {
  const snapshot = unconsumedOnly
    ? peekUnconsumedOutput(session, maxOutputTokens)
    : truncateOutput(session.buffer, maxOutputTokens);
  return fromSnapshot(session, waitMs, snapshot);
}

export function makeSnapshotSince(
  session: ExecResultSessionState,
  waitMs: number,
  baselineOffset: number,
  maxOutputTokens?: number,
): UnifiedExecResult {
  return fromSnapshot(session, waitMs, peekOutputSince(session, baselineOffset, maxOutputTokens));
}
