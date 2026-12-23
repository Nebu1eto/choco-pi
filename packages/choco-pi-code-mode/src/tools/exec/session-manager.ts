import {
  detachFromSource,
  normalizePipeOutput,
  releaseConsumedOutput,
  storedByteLength,
  truncateOutput,
  truncateToTail,
} from "./output.ts";
import {
  createBridgeSessionRuntime,
  type BridgeExecInput,
  type BridgeExecSession,
  type BridgeSessionHooks,
  type BridgeSessionRuntime,
} from "./bridge-session.ts";
import {
  DEFAULT_EXEC_YIELD_TIME_MS,
  DEFAULT_MAX_EMPTY_WRITE_YIELD_TIME_MS,
  DEFAULT_WRITE_YIELD_TIME_MS,
  clampExecYieldTime,
  clampWriteYieldTime,
  normalizeMinEmptyWriteYieldTime,
  normalizeMinNonInteractiveExecYieldTime,
  resolveExecution,
  resolveShell,
  resolveWorkdir,
} from "./shell.ts";
import { registerAbortHandler, waitForExitOrInactivity } from "./wait.ts";
import {
  EARLIER_OUTPUT_OMITTED_NOTICE,
  makeCompactedResult,
  makeExecResult,
  makeRetiredResult,
  makeSnapshotResult,
  makeSnapshotSince,
  retireResult,
  snapshotSession,
  type CompletedResult,
  type RetiredResult,
} from "./results.ts";

export interface UnifiedExecResult {
  chunk_id: string;
  wall_time_seconds: number;
  output: string;
  exit_code?: number | undefined;
  session_id?: number | undefined;
  original_token_count?: number | undefined;
}

export interface ExecSessionSnapshot {
  id: number;
  command: string;
  running: boolean;
  exitCode?: number | undefined;
  startedAt: number;
  updatedAt: number;
  outputTail: string;
  terminating: boolean;
}

export type ExecSessionChangeReason = "start" | "output" | "exit" | "terminate";

export interface ExecCommandInput {
  cmd: string;
  workdir?: string | undefined;
  shell?: string | undefined;
  defaultShell?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  tty?: boolean | undefined;
  yield_time_ms?: number | undefined;
  max_yield_time_ms?: number | undefined;
  max_output_tokens?: number | undefined;
  login?: boolean | undefined;
}

export interface WriteStdinInput {
  session_id: number;
  chars?: string | undefined;
  yield_time_ms?: number | undefined;
  max_output_tokens?: number | undefined;
}

type ExecSession = BridgeExecSession;

export type ExecSessionUpdateCallback = (result: UnifiedExecResult) => void;

export interface ExecSessionManager {
  setBaseEnv(env: NodeJS.ProcessEnv): void;
  exec(
    input: ExecCommandInput,
    cwd: string,
    signal?: AbortSignal,
    onUpdate?: ExecSessionUpdateCallback,
  ): Promise<UnifiedExecResult>;
  write(
    input: WriteStdinInput,
    signal?: AbortSignal,
    onUpdate?: ExecSessionUpdateCallback,
  ): Promise<UnifiedExecResult>;
  hasSession(sessionId: number): boolean;
  getSessionCommand(sessionId: number): string | undefined;
  listSessions(maxOutputChars?: number): ExecSessionSnapshot[];
  terminateSession(sessionId: number): boolean;
  onSessionChange(listener: (reason: ExecSessionChangeReason) => void): () => void;
  onSessionExit(listener: (sessionId: number, command: string) => void): () => void;
  shutdown(): Promise<void>;
}

export interface ExecSessionManagerOptions {
  env?: NodeJS.ProcessEnv | undefined;
  bridgeBinaryPath?: (() => string | undefined) | undefined;
  defaultExecYieldTimeMs?: number | undefined;
  defaultWriteYieldTimeMs?: number | undefined;
  minNonInteractiveExecYieldTimeMs?: number | undefined;
  minEmptyWriteYieldTimeMs?: number | undefined;
  maxEmptyWriteYieldTimeMs?: number | undefined;
  maxSessionBufferChars?: number | undefined;
}

const MAX_COMMAND_HISTORY = 256;
const MAX_COMPLETED_SESSION_HISTORY = 32;
const MAX_RETIRED_SESSION_HISTORY = 1_024;
const MAX_COMPLETED_SESSION_OUTPUT_CHARS = 64 * 1024;
const MAX_COMPLETED_SESSION_OUTPUT_TOKENS = MAX_COMPLETED_SESSION_OUTPUT_CHARS / 4;
const MAX_UNREAD_OUTPUT_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_TTY_SESSION_BUFFER_CHARS = 1024 * 1024;
const DEFAULT_MAX_PIPE_SESSION_BUFFER_CHARS = 8 * 1024 * 1024;
const TERMINATE_ESCALATE_MS = 2_000;

interface YieldTiming {
  defaultExecYieldTimeMs: number;
  defaultWriteYieldTimeMs: number;
  minNonInteractiveExecYieldTimeMs: number;
  minEmptyWriteYieldTimeMs: number;
  maxEmptyWriteYieldTimeMs: number;
}

interface SessionManagerState {
  nextSessionId: number;
  sessions: Map<number, ExecSession>;
  commandHistory: Map<number, string>;
  completedResults: Map<number, CompletedResult>;
  retiredResults: Map<number, RetiredResult>;
  unreadOutputBytes: Map<number, number>;
  totalUnreadOutputBytes: number;
  changeListeners: Set<(reason: ExecSessionChangeReason) => void>;
  exitListeners: Set<(sessionId: number, command: string) => void>;
  bridgeSessions: BridgeSessionRuntime;
  bridgeHooks: BridgeSessionHooks;
  shuttingDown: boolean;
  shutdownPromise: Promise<void> | undefined;
  baseEnv: NodeJS.ProcessEnv;
  timing: YieldTiming;
  configuredMaxSessionBufferChars: number | undefined;
}

export function createExecSessionManager(
  options: ExecSessionManagerOptions = {},
): ExecSessionManager {
  const state = createManagerState(options);
  return {
    setBaseEnv: (env) => {
      state.baseEnv = { ...env };
    },
    exec: (input, cwd, signal, onUpdate) => execCommand(state, input, cwd, signal, onUpdate),
    write: (input, signal, onUpdate) => writeStdin(state, input, signal, onUpdate),
    hasSession: (sessionId) => state.sessions.has(sessionId),
    getSessionCommand: (sessionId) =>
      state.sessions.get(sessionId)?.command ?? state.commandHistory.get(sessionId),
    listSessions: (maxOutputChars) => listRunningSessions(state, maxOutputChars),
    terminateSession: (sessionId) => terminateSession(state, sessionId),
    onSessionChange: (listener) => {
      state.changeListeners.add(listener);
      return () => state.changeListeners.delete(listener);
    },
    onSessionExit: (listener) => {
      state.exitListeners.add(listener);
      return () => state.exitListeners.delete(listener);
    },
    shutdown: () => shutdownManager(state),
  };
}

function createManagerState(options: ExecSessionManagerOptions): SessionManagerState {
  const state: SessionManagerState = {
    nextSessionId: 1,
    sessions: new Map(),
    commandHistory: new Map(),
    completedResults: new Map(),
    retiredResults: new Map(),
    unreadOutputBytes: new Map(),
    totalUnreadOutputBytes: 0,
    changeListeners: new Set(),
    exitListeners: new Set(),
    bridgeSessions: createBridgeSessionRuntime(options.bridgeBinaryPath),
    bridgeHooks: {
      isOwned: (session) => !state.shuttingDown && state.sessions.get(session.id) === session,
      onOutput: (session, text) => {
        appendOutput(state, session, text);
      },
      onExit: (session) => {
        finalizeSession(state, session);
      },
    },
    shuttingDown: false,
    shutdownPromise: undefined,
    baseEnv: { ...(options.env ?? process.env) },
    timing: resolveYieldTiming(options),
    configuredMaxSessionBufferChars:
      options.maxSessionBufferChars === undefined
        ? undefined
        : Math.max(1024, options.maxSessionBufferChars),
  };
  return state;
}

function resolveYieldTiming(options: ExecSessionManagerOptions): YieldTiming {
  const minEmptyWriteYieldTimeMs = normalizeMinEmptyWriteYieldTime(
    options.minEmptyWriteYieldTimeMs,
  );
  return {
    defaultExecYieldTimeMs: options.defaultExecYieldTimeMs ?? DEFAULT_EXEC_YIELD_TIME_MS,
    defaultWriteYieldTimeMs: options.defaultWriteYieldTimeMs ?? DEFAULT_WRITE_YIELD_TIME_MS,
    minNonInteractiveExecYieldTimeMs: normalizeMinNonInteractiveExecYieldTime(
      options.minNonInteractiveExecYieldTimeMs,
    ),
    minEmptyWriteYieldTimeMs,
    maxEmptyWriteYieldTimeMs: Math.max(
      minEmptyWriteYieldTimeMs,
      options.maxEmptyWriteYieldTimeMs ?? DEFAULT_MAX_EMPTY_WRITE_YIELD_TIME_MS,
    ),
  };
}

function isRunning(session: ExecSession): boolean {
  return session.exitCode === undefined || session.exitCode === null;
}

function evictOldest<K, V>(map: Map<K, V>, limit: number): void {
  if (map.size <= limit) return;
  const oldest = map.keys().next().value;
  if (oldest !== undefined) map.delete(oldest);
}

function rememberCommand(state: SessionManagerState, sessionId: number, command: string): void {
  state.commandHistory.set(sessionId, command);
  evictOldest(state.commandHistory, MAX_COMMAND_HISTORY);
}

function rememberRetiredResult(
  state: SessionManagerState,
  sessionId: number,
  completed: CompletedResult,
): void {
  state.retiredResults.set(sessionId, retireResult(completed));
  evictOldest(state.retiredResults, MAX_RETIRED_SESSION_HISTORY);
}

function evictCompletedResult(state: SessionManagerState): void {
  const { completedResults } = state;
  if (completedResults.size <= MAX_COMPLETED_SESSION_HISTORY) return;
  const entries = [...completedResults];
  const evicted = entries.find(([, { delivered }]) => delivered) ?? entries[0];
  if (!evicted) return;
  const [sessionId, completed] = evicted;
  completedResults.delete(sessionId);
  rememberRetiredResult(state, sessionId, completed);
}

function rememberCompletedResult(
  state: SessionManagerState,
  sessionId: number,
  completed: CompletedResult,
): void {
  const bounded = truncateToTail(completed.result.output, MAX_COMPLETED_SESSION_OUTPUT_CHARS);
  const omission = bounded.removed > 0 ? EARLIER_OUTPUT_OMITTED_NOTICE : "";
  const output = detachFromSource(omission + bounded.output);
  state.completedResults.set(sessionId, { ...completed, result: { ...completed.result, output } });
  evictCompletedResult(state);
}

function replayCompletedResult(
  { result, notice }: CompletedResult,
  maxOutputTokens?: number,
): UnifiedExecResult {
  const originalCharCount =
    result.original_token_count === undefined
      ? result.output.length
      : result.original_token_count * 4;
  const replayed = truncateOutput(result.output, maxOutputTokens, originalCharCount);
  return { ...result, ...replayed, output: notice + replayed.output };
}

function chargeUnreadOutput(state: SessionManagerState, session: ExecSession): void {
  const bytes = storedByteLength(session.buffer);
  state.unreadOutputBytes.set(session.id, bytes);
  state.totalUnreadOutputBytes += bytes;
}

function dischargeUnreadOutput(state: SessionManagerState, sessionId: number): void {
  state.totalUnreadOutputBytes -= state.unreadOutputBytes.get(sessionId) ?? 0;
  state.unreadOutputBytes.delete(sessionId);
}

function compactExitedSessions(state: SessionManagerState): void {
  for (const sessionId of state.unreadOutputBytes.keys()) {
    if (state.totalUnreadOutputBytes <= MAX_UNREAD_OUTPUT_BYTES) return;
    dischargeUnreadOutput(state, sessionId);
    const session = state.sessions.get(sessionId);
    if (!session) continue;
    state.sessions.delete(sessionId);
    rememberCompletedResult(
      state,
      sessionId,
      makeCompactedResult(session, MAX_COMPLETED_SESSION_OUTPUT_TOKENS),
    );
  }
}

function retainUnreadOutput(state: SessionManagerState, session: ExecSession): void {
  if (isRunning(session) || session.attachedCallers > 0) return;
  if (state.sessions.get(session.id) !== session) return;
  releaseConsumedOutput(session);
  if (session.buffer.length === 0) {
    state.sessions.delete(session.id);
    rememberRetiredResult(
      state,
      session.id,
      makeCompactedResult(session, MAX_COMPLETED_SESSION_OUTPUT_TOKENS),
    );
    return;
  }
  chargeUnreadOutput(state, session);
  compactExitedSessions(state);
}

function attachCaller(state: SessionManagerState, session: ExecSession): void {
  session.attachedCallers += 1;
  dischargeUnreadOutput(state, session.id);
}

function detachCaller(state: SessionManagerState, session: ExecSession): void {
  session.attachedCallers -= 1;
  retainUnreadOutput(state, session);
}

function finishResult(
  state: SessionManagerState,
  session: ExecSession,
  waitMs: number,
  maxOutputTokens?: number,
): UnifiedExecResult {
  const replaySnapshot =
    isRunning(session) || !state.sessions.has(session.id)
      ? undefined
      : makeSnapshotResult(session, waitMs, MAX_COMPLETED_SESSION_OUTPUT_TOKENS, true);
  const result = makeExecResult(
    session,
    waitMs,
    maxOutputTokens,
    (exposed) => {
      exposeSession(state, exposed);
    },
    (sessionId) => state.sessions.delete(sessionId),
  );
  if (!replaySnapshot || state.sessions.has(session.id)) return result;
  rememberCompletedResult(state, session.id, {
    result: {
      ...replaySnapshot,
      chunk_id: result.chunk_id,
      wall_time_seconds: result.wall_time_seconds,
    },
    notice: "",
    delivered: true,
  });
  return result;
}

function notify(
  state: SessionManagerState,
  session: ExecSession,
  reason: ExecSessionChangeReason = "output",
): void {
  session.updatedAt = Date.now();
  for (const listener of session.listeners) {
    listener();
  }
  if (session.exposed) notifyChanged(state, reason);
}

function notifyChanged(state: SessionManagerState, reason: ExecSessionChangeReason): void {
  for (const listener of state.changeListeners) {
    listener(reason);
  }
}

function finalizeSession(
  state: SessionManagerState,
  session: ExecSession,
  reason: ExecSessionChangeReason = "exit",
): void {
  if (session.finalized) return;
  session.finalized = true;
  for (const listener of state.exitListeners) {
    listener(session.id, session.command);
  }
  notify(state, session, reason);
  retainUnreadOutput(state, session);
}

function exposeSession(state: SessionManagerState, session: ExecSession): void {
  if (session.exposed || !isRunning(session)) return;
  session.exposed = true;
  notifyChanged(state, "start");
}

function sessionBufferLimit(state: SessionManagerState, session: ExecSession): number {
  if (state.configuredMaxSessionBufferChars !== undefined) {
    return state.configuredMaxSessionBufferChars;
  }
  return session.tty ? DEFAULT_MAX_TTY_SESSION_BUFFER_CHARS : DEFAULT_MAX_PIPE_SESSION_BUFFER_CHARS;
}

function appendOutput(state: SessionManagerState, session: ExecSession, text: string): void {
  if (text.length === 0) return;
  const maxSessionBufferChars = sessionBufferLimit(state, session);
  let raw = text;
  if (!session.tty && raw.length > maxSessionBufferChars) {
    const bounded = truncateToTail(raw, maxSessionBufferChars);
    session.bufferStartOffset += session.buffer.length + bounded.removed;
    session.buffer = "";
    raw = bounded.output;
  }
  const output = session.tty ? raw : normalizePipeOutput(raw);
  session.buffer += output;
  session.outputVersion += 1;
  if (session.buffer.length > maxSessionBufferChars * 2) {
    const bounded = truncateToTail(session.buffer, maxSessionBufferChars);
    session.buffer = bounded.output;
    session.bufferStartOffset += bounded.removed;
  }
  notify(state, session);
}

function startExecSession(
  state: SessionManagerState,
  input: ExecCommandInput,
  cwd: string,
  signal: AbortSignal | undefined,
): ExecSession {
  const requestedShell = input.shell ?? input.defaultShell;
  const shell = resolveShell(requestedShell);
  const workdir = resolveWorkdir(cwd, input.workdir);
  const execution = resolveExecution(requestedShell, input.cmd, input.env, state.baseEnv);
  const bridgeInput: BridgeExecInput = {
    command: input.cmd,
    executionCommand: execution.command,
    executionEnv: execution.env,
  };
  if (input.tty !== undefined) bridgeInput.tty = input.tty;
  if (input.login !== undefined) bridgeInput.login = input.login;
  const bridgeArgs: Parameters<BridgeSessionRuntime["create"]>[0] = {
    id: state.nextSessionId++,
    input: bridgeInput,
    workdir,
    shell,
    hooks: state.bridgeHooks,
  };
  if (signal) bridgeArgs.signal = signal;
  const session = state.bridgeSessions.create(bridgeArgs);
  state.sessions.set(session.id, session);
  rememberCommand(state, session.id, session.command);
  return session;
}

function execProgressReporter(
  session: ExecSession,
  maxOutputTokens: number | undefined,
  onUpdate: ExecSessionUpdateCallback | undefined,
): ((elapsedMs: number) => void) | undefined {
  if (!onUpdate) return undefined;
  return (elapsedMs) => {
    onUpdate(makeSnapshotResult(session, elapsedMs, maxOutputTokens));
  };
}

function writeProgressReporter(
  session: ExecSession,
  updateBaseline: number,
  maxOutputTokens: number | undefined,
  onUpdate: ExecSessionUpdateCallback | undefined,
): ((elapsedMs: number) => void) | undefined {
  if (!onUpdate) return undefined;
  return (elapsedMs) => {
    onUpdate(makeSnapshotSince(session, elapsedMs, updateBaseline, maxOutputTokens));
  };
}

function execYieldTimeFor(
  state: SessionManagerState,
  session: ExecSession,
  input: ExecCommandInput,
): number {
  return clampExecYieldTime(
    input.yield_time_ms,
    state.timing.defaultExecYieldTimeMs,
    session.interactive,
    state.timing.minNonInteractiveExecYieldTimeMs,
    input.max_yield_time_ms,
  );
}

async function execCommand(
  state: SessionManagerState,
  input: ExecCommandInput,
  cwd: string,
  signal: AbortSignal | undefined,
  onUpdate: ExecSessionUpdateCallback | undefined,
): Promise<UnifiedExecResult> {
  if (state.shuttingDown) throw new Error("exec manager is shut down");
  const session = startExecSession(state, input, cwd, signal);
  attachCaller(state, session);
  const abortCleanup = registerAbortHandler(signal, () => {
    if (isRunning(session)) {
      void state.bridgeSessions.terminate(session).catch(() => {});
    }
  });

  try {
    onUpdate?.(makeSnapshotResult(session, 0, input.max_output_tokens, true));
    const execYieldMs = execYieldTimeFor(state, session, input);
    const maxExecWaitMs = Math.max(execYieldMs, input.max_yield_time_ms ?? execYieldMs);
    const waitedMs = await waitForExitOrInactivity(
      session,
      execYieldMs,
      maxExecWaitMs,
      signal,
      execProgressReporter(session, input.max_output_tokens, onUpdate),
    );
    await state.bridgeSessions.waitForStartup(session, signal);
    if (session.started) await state.bridgeSessions.poll(session, state.bridgeHooks, 0);
    if (isRunning(session))
      session.nextEmptyPollYieldMs = growEmptyPollYield(
        Math.max(execYieldMs, waitedMs),
        state.timing.maxEmptyWriteYieldTimeMs,
      );
    return finishResult(state, session, waitedMs, input.max_output_tokens);
  } catch (error) {
    if (signal?.aborted) state.sessions.delete(session.id);
    throw error;
  } finally {
    abortCleanup();
    detachCaller(state, session);
  }
}

function retiredResultFor(state: SessionManagerState, sessionId: number): UnifiedExecResult {
  const retired = state.retiredResults.get(sessionId);
  if (retired) return makeRetiredResult(retired);
  const wasIssued = Number.isInteger(sessionId) && sessionId > 0 && sessionId < state.nextSessionId;
  throw new Error(
    wasIssued
      ? `Process id ${sessionId} is no longer tracked; its exit code and output were discarded`
      : `Unknown process id ${sessionId}`,
  );
}

function replayExitedSession(
  state: SessionManagerState,
  input: WriteStdinInput,
): UnifiedExecResult {
  const completed = state.completedResults.get(input.session_id);
  const exited = completed?.result ?? retiredResultFor(state, input.session_id);
  if ((input.chars ?? "").length > 0) {
    throw new Error(
      `Process id ${input.session_id} already exited with code ${exited.exit_code}; cannot write stdin`,
    );
  }
  if (!completed) return exited;
  completed.delivered = true;
  return replayCompletedResult(completed, input.max_output_tokens);
}

function assertAcceptsStdin(session: ExecSession): void {
  if (session.interactive) return;
  throw new Error(
    "stdin is closed for this session; rerun exec_command with tty=true to keep stdin open",
  );
}

function writeYieldTimeFor(
  state: SessionManagerState,
  session: ExecSession,
  input: WriteStdinInput,
  isEmptyPoll: boolean,
): number {
  const requestedYieldMs = clampWriteYieldTime(
    input.yield_time_ms,
    state.timing.defaultWriteYieldTimeMs,
    isEmptyPoll,
    state.timing.minEmptyWriteYieldTimeMs,
    state.timing.maxEmptyWriteYieldTimeMs,
  );
  if (!isEmptyPoll) return requestedYieldMs;
  return Math.max(requestedYieldMs, session.nextEmptyPollYieldMs ?? 0);
}

async function writeStdin(
  state: SessionManagerState,
  input: WriteStdinInput,
  signal: AbortSignal | undefined,
  onUpdate: ExecSessionUpdateCallback | undefined,
): Promise<UnifiedExecResult> {
  if (state.shuttingDown) throw new Error("exec manager is shut down");
  if (signal?.aborted) {
    throw new Error("write_stdin aborted");
  }
  const session = state.sessions.get(input.session_id);
  if (!session) return replayExitedSession(state, input);
  attachCaller(state, session);
  try {
    return await writeToSession(state, session, input, signal, onUpdate);
  } finally {
    detachCaller(state, session);
  }
}

async function writeToSession(
  state: SessionManagerState,
  session: ExecSession,
  input: WriteStdinInput,
  signal: AbortSignal | undefined,
  onUpdate: ExecSessionUpdateCallback | undefined,
): Promise<UnifiedExecResult> {
  const updateBaseline = session.bufferStartOffset + session.buffer.length;
  const chars = input.chars ?? "";
  const isEmptyPoll = chars.length === 0;
  if (!isEmptyPoll) {
    assertAcceptsStdin(session);
    await state.bridgeSessions.write(session, chars);
    session.nextEmptyPollYieldMs = undefined;
  }
  onUpdate?.(makeSnapshotSince(session, 0, updateBaseline, input.max_output_tokens));
  const effectiveYieldMs = writeYieldTimeFor(state, session, input, isEmptyPoll);
  const waitedMs =
    session.exitCode === undefined
      ? await waitForExitOrInactivity(
          session,
          effectiveYieldMs,
          effectiveYieldMs,
          signal,
          writeProgressReporter(session, updateBaseline, input.max_output_tokens, onUpdate),
        )
      : 0;
  await state.bridgeSessions.waitForStartup(session, signal);
  if (session.started) await state.bridgeSessions.poll(session, state.bridgeHooks, 0);
  signal?.throwIfAborted();
  if (isEmptyPoll && isRunning(session))
    session.nextEmptyPollYieldMs = growEmptyPollYield(
      effectiveYieldMs,
      state.timing.maxEmptyWriteYieldTimeMs,
    );
  return finishResult(state, session, waitedMs, input.max_output_tokens);
}

function listRunningSessions(
  state: SessionManagerState,
  maxOutputChars: number | undefined,
): ExecSessionSnapshot[] {
  const snapshotsById = new Map<number, ExecSessionSnapshot>();
  for (const session of state.sessions.values()) {
    if (!session.exposed || !isRunning(session)) continue;
    snapshotsById.set(session.id, snapshotSession(session, maxOutputChars));
  }
  return Array.from(snapshotsById.values()).sort((a, b) => a.id - b.id);
}

function terminateSession(state: SessionManagerState, sessionId: number): boolean {
  const session = state.sessions.get(sessionId);
  if (!session || session.exitCode !== undefined || session.terminating) return false;
  session.terminating = true;
  void state.bridgeSessions.terminate(session).catch(() => {});
  setTimeout(() => {
    if (state.shuttingDown) return;
    if (isRunning(session)) void state.bridgeSessions.terminate(session).catch(() => {});
  }, TERMINATE_ESCALATE_MS).unref();
  notify(state, session, "terminate");
  return true;
}

function shutdownManager(state: SessionManagerState): Promise<void> {
  return (state.shutdownPromise ??= (async () => {
    state.shuttingDown = true;
    try {
      await state.bridgeSessions.shutdown();
    } finally {
      state.sessions.clear();
      state.commandHistory.clear();
      state.completedResults.clear();
      state.retiredResults.clear();
      state.unreadOutputBytes.clear();
      state.totalUnreadOutputBytes = 0;
    }
  })());
}

function growEmptyPollYield(currentMs: number, maximumMs: number): number {
  return Math.min(maximumMs, currentMs * 2);
}
