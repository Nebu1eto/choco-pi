import { StringDecoder } from "node:string_decoder";
import { getCodexShellArgs } from "../../adapter/prompt/runtime-shell.ts";
import {
  chunkToBytes,
  createExecBridgeClient,
  type BridgeReadResponse,
  type ExecBridgeClient,
} from "./bridge-client.ts";
import { formatDroppedOutputNotice } from "./output.ts";

const EXIT_OUTPUT_GRACE_MS = 100;
const MIN_IDLE_GAP_MS = 5;
const MAX_IDLE_GAP_MS = 40;
const SILENT_IDLE_GAP_MS = 100;
const SILENT_AFTER_MS = 5_000;

export interface BridgeExecInput {
  command: string;
  executionCommand: string;
  executionEnv: NodeJS.ProcessEnv;
  tty?: boolean | undefined;
  login?: boolean | undefined;
}

export interface BridgeExecSession {
  id: number;
  processId: string;
  startup: Promise<void>;
  started: boolean;
  tty: boolean;
  command: string;
  buffer: string;
  bufferStartOffset: number;
  emittedOffset: number;
  outputVersion: number;
  exitCode: number | null | undefined;
  listeners: Set<() => void>;
  interactive: boolean;
  nextEmptyPollYieldMs?: number | undefined;
  lastSeq: number;
  droppedChunks: number;
  startedAt: number;
  updatedAt: number;
  finalized: boolean;
  exposed: boolean;
  terminating: boolean;
  attachedCallers: number;
  outputDecoders: Record<"stdout" | "stderr" | "pty", StringDecoder>;
  outputDecodersFlushed: boolean;
  postExitIdleSince?: number | undefined;
  observedExitCode?: number | null | undefined;
}

export interface BridgeSessionHooks {
  isOwned(session: BridgeExecSession): boolean;
  onOutput(session: BridgeExecSession, text: string): void;
  onExit(session: BridgeExecSession): void;
}

export interface BridgeSessionRuntime {
  create(args: {
    id: number;
    input: BridgeExecInput;
    workdir: string;
    shell: string;
    signal?: AbortSignal | undefined;
    hooks: BridgeSessionHooks;
  }): BridgeExecSession;
  poll(
    session: BridgeExecSession,
    hooks: BridgeSessionHooks,
    waitMs?: number,
    maxBytes?: number,
  ): Promise<void>;
  waitForStartup(session: BridgeExecSession, signal?: AbortSignal): Promise<void>;
  write(session: BridgeExecSession, chars: string): Promise<void>;
  terminate(session: BridgeExecSession): Promise<void>;
  shutdown(): Promise<void>;
}

function isRunning(session: BridgeExecSession): boolean {
  return session.exitCode === undefined || session.exitCode === null;
}

function setClosedExitCode(session: BridgeExecSession, code: number | null | undefined): void {
  if (!isRunning(session)) return;
  if (session.terminating) {
    session.exitCode = code === undefined || code === null || code === 0 ? 143 : code;
    return;
  }
  session.exitCode = code ?? 1;
}

function failSession(session: BridgeExecSession, hooks: BridgeSessionHooks, message: string): void {
  hooks.onOutput(session, `${message}\n`);
  session.exitCode = 1;
  hooks.onExit(session);
}

function noteDroppedChunks(
  session: BridgeExecSession,
  hooks: BridgeSessionHooks,
  firstSeq: number | undefined,
): void {
  if (firstSeq === undefined || firstSeq <= session.lastSeq + 1) return;
  const dropped = firstSeq - session.lastSeq - 1;
  session.droppedChunks += dropped;
  hooks.onOutput(session, formatDroppedOutputNotice(dropped));
  session.lastSeq = firstSeq - 1;
}

function emitChunks(
  session: BridgeExecSession,
  hooks: BridgeSessionHooks,
  chunks: BridgeReadResponse["chunks"],
): boolean {
  let emitted = false;
  for (const chunk of chunks ?? []) {
    if (chunk.seq <= session.lastSeq) continue;
    hooks.onOutput(session, session.outputDecoders[chunk.stream].write(chunkToBytes(chunk.chunk)));
    session.lastSeq = chunk.seq;
    emitted = true;
  }
  return emitted;
}

function noteExit(
  session: BridgeExecSession,
  exitCode: number | null | undefined,
  receivedOutput: boolean,
): void {
  session.observedExitCode = exitCode;
  if (session.postExitIdleSince === undefined || receivedOutput) {
    session.postExitIdleSince = Date.now();
  }
}

function postExitIdleElapsed(session: BridgeExecSession): boolean {
  return (
    session.postExitIdleSince !== undefined &&
    Date.now() - session.postExitIdleSince >= EXIT_OUTPUT_GRACE_MS
  );
}

function closeSession(
  session: BridgeExecSession,
  hooks: BridgeSessionHooks,
  exitCode: number | null | undefined,
): void {
  if (!isRunning(session) && session.outputDecodersFlushed) return;
  if (!session.outputDecodersFlushed) {
    session.outputDecodersFlushed = true;
    for (const decoder of Object.values(session.outputDecoders))
      hooks.onOutput(session, decoder.end());
  }
  setClosedExitCode(session, exitCode ?? session.observedExitCode);
  hooks.onExit(session);
}

function createSessionPoller(bridge: ExecBridgeClient): BridgeSessionRuntime["poll"] {
  return async (session, hooks, waitMs = 0, maxBytes) => {
    if (!hooks.isOwned(session)) return;
    const response = await bridge.read({
      op: "read",
      process_id: session.processId,
      after_seq: session.lastSeq,
      max_bytes: maxBytes,
      wait_ms: waitMs,
    });
    noteDroppedChunks(session, hooks, response.chunks?.[0]?.seq);
    const receivedOutput = emitChunks(session, hooks, response.chunks);
    session.lastSeq = Math.max(session.lastSeq, response.nextSeq - 1);
    if (response.exited) noteExit(session, response.exitCode, receivedOutput);
    if (response.closed || postExitIdleElapsed(session)) {
      closeSession(session, hooks, response.exitCode);
    }
  };
}

function newBridgeExecSession(id: number, input: BridgeExecInput): BridgeExecSession {
  const now = Date.now();
  return {
    id,
    processId: `pi-${id}`,
    startup: Promise.resolve(),
    started: false,
    tty: Boolean(input.tty),
    command: input.command,
    buffer: "",
    bufferStartOffset: 0,
    emittedOffset: 0,
    outputVersion: 0,
    exitCode: undefined,
    listeners: new Set(),
    interactive: Boolean(input.tty),
    lastSeq: 0,
    droppedChunks: 0,
    startedAt: now,
    updatedAt: now,
    finalized: false,
    exposed: false,
    terminating: false,
    attachedCallers: 0,
    outputDecoders: {
      stdout: new StringDecoder("utf8"),
      stderr: new StringDecoder("utf8"),
      pty: new StringDecoder("utf8"),
    },
    outputDecodersFlushed: false,
  };
}

async function waitForStartup(session: BridgeExecSession, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    await session.startup;
    return;
  }
  if (signal.aborted) throw new Error("exec_command aborted");
  let removeAbortListener = () => {};
  const aborted = new Promise<never>((_, reject) => {
    const onAbort = () => {
      reject(new Error("exec_command aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    removeAbortListener = () => {
      signal.removeEventListener("abort", onAbort);
    };
  });
  try {
    await Promise.race([session.startup, aborted]);
  } finally {
    removeAbortListener();
  }
}

interface SessionScheduler {
  add(session: BridgeExecSession, hooks: BridgeSessionHooks): void;
  expectActivity(): void;
  stop(): void;
}

function createIdlePacer() {
  let gapMs = MIN_IDLE_GAP_MS;
  let lastActivityAt = 0;
  let wake = () => {};
  return {
    currentGapMs: () => gapMs,
    expectActivity(): void {
      gapMs = MIN_IDLE_GAP_MS;
      lastActivityAt = performance.now();
      wake();
    },
    widenGap(): void {
      gapMs =
        performance.now() - lastActivityAt >= SILENT_AFTER_MS
          ? SILENT_IDLE_GAP_MS
          : Math.min(gapMs * 2, MAX_IDLE_GAP_MS);
    },
    rest: (durationMs: number): Promise<void> =>
      new Promise((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          wake = () => {};
          resolve();
        };
        const timer = setTimeout(finish, Math.max(0, durationMs));
        wake = finish;
      }),
    wake: () => {
      wake();
    },
  };
}

function createSessionScheduler(poll: BridgeSessionRuntime["poll"]): SessionScheduler {
  const live = new Map<BridgeExecSession, BridgeSessionHooks>();
  const pacer = createIdlePacer();
  let running = false;
  let stopped = false;

  const onlySessionWaitMs = () => Math.min(pacer.currentGapMs(), MAX_IDLE_GAP_MS);

  async function readSession(
    session: BridgeExecSession,
    hooks: BridgeSessionHooks,
  ): Promise<boolean> {
    if (!hooks.isOwned(session) || !isRunning(session)) {
      live.delete(session);
      return false;
    }
    const previousSeq = session.lastSeq;
    try {
      await poll(session, hooks, live.size === 1 ? onlySessionWaitMs() : 0);
    } catch (error) {
      live.delete(session);
      if (isRunning(session))
        failSession(session, hooks, error instanceof Error ? error.message : String(error));
    }
    return session.lastSeq !== previousSeq;
  }

  async function sweep(): Promise<boolean> {
    let active = false;
    for (const [session, hooks] of live) {
      if (await readSession(session, hooks)) active = true;
    }
    return active;
  }

  async function sweepThenRest(): Promise<void> {
    const startedAt = performance.now();
    if (await sweep()) {
      pacer.expectActivity();
      return;
    }
    if (stopped || live.size === 0) return;
    const restMs =
      live.size === 1
        ? onlySessionWaitMs() - (performance.now() - startedAt)
        : pacer.currentGapMs();
    pacer.widenGap();
    if (restMs > 0) await pacer.rest(restMs);
  }

  async function run(): Promise<void> {
    running = true;
    try {
      while (live.size > 0 && !stopped) await sweepThenRest();
    } finally {
      running = false;
      if (live.size > 0 && !stopped) void run();
    }
  }

  return {
    add(session, hooks) {
      live.set(session, hooks);
      pacer.expectActivity();
      if (!running) void run();
    },
    expectActivity: () => {
      pacer.expectActivity();
    },
    stop() {
      stopped = true;
      pacer.wake();
    },
  };
}

export function createBridgeSessionRuntime(
  binaryPath?: () => string | undefined,
): BridgeSessionRuntime {
  const bridge = createExecBridgeClient(binaryPath);
  const poll = createSessionPoller(bridge);
  const scheduler = createSessionScheduler(poll);

  async function start(
    session: BridgeExecSession,
    args: Parameters<BridgeSessionRuntime["create"]>[0],
  ): Promise<void> {
    const { input, workdir, shell, signal, hooks } = args;
    try {
      const shellArgs = getCodexShellArgs(shell, input.executionCommand, input.login ?? true);
      await bridge.request({
        op: "exec",
        process_id: session.processId,
        argv: [shell, ...shellArgs],
        cwd: workdir,
        env: input.executionEnv,
        tty: Boolean(input.tty),
        pipe_stdin: Boolean(input.tty),
        arg0: null,
      });
      session.started = true;
      if (signal?.aborted) {
        session.terminating = true;
        await bridge.request({ op: "terminate", process_id: session.processId });
      }
      scheduler.add(session, hooks);
    } catch (error) {
      failSession(session, hooks, error instanceof Error ? error.message : String(error));
    }
  }

  return {
    create(args) {
      scheduler.expectActivity();
      const session = newBridgeExecSession(args.id, args.input);
      session.startup = start(session, args);
      return session;
    },
    poll: (session, hooks, waitMs, maxBytes) => {
      scheduler.expectActivity();
      return poll(session, hooks, waitMs, maxBytes);
    },
    waitForStartup,
    write: async (session, chars) => {
      scheduler.expectActivity();
      await bridge.request({
        op: "write",
        process_id: session.processId,
        chunk: Array.from(Buffer.from(chars, "utf8")),
      });
      scheduler.expectActivity();
    },
    terminate: async (session) => {
      scheduler.expectActivity();
      await bridge.request({ op: "terminate", process_id: session.processId });
      scheduler.expectActivity();
    },
    shutdown: () => {
      scheduler.stop();
      return bridge.shutdown();
    },
  };
}
