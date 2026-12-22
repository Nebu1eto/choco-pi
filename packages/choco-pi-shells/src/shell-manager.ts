import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { isBoolean } from "@choco-pi/shared/runtime-values";
import { errorCode, errorMessage } from "@choco-pi/shared/value-guards";

const DEFAULT_BUFFER_BYTES = 1024 * 1024;
const DEFAULT_READ_BYTES = 64 * 1024;
const MAX_READ_BYTES = 256 * 1024;
const DEFAULT_STOP_GRACE_MS = 2_000;
const DEFAULT_OUTPUT_DRAIN_MS = 250;
const DEFAULT_KILL_FINALIZE_MS = 250;
const DEFAULT_COMPLETED_RECORD_CAP = 64;

export type ShellState = "running" | "exited" | "stopped" | "failed";

export type CancelScheduledTimer = () => void;

export type ShellTimerScheduler = (callback: () => void, delayMs: number) => CancelScheduledTimer;

export interface ShellManagerOptions {
  shell?: string;
  shellArgs?: readonly string[];
  bufferBytes?: number;
  stopGraceMs?: number;
  outputDrainMs?: number;
  killFinalizeMs?: number;
  completedRecordCap?: number;
  scheduleTimer?: ShellTimerScheduler;
}

export interface StartShellInput {
  ownerId: string;
  command: string;
  cwd: string;
  name?: string;
  toolCallId?: string;
  env?: Readonly<Record<string, string>>;
}

export interface ShellResult {
  shellId: string;
  ownerId: string;
  name?: string;
  command: string;
  cwd: string;
  state: ShellState;
  pid?: number;
  exitCode?: number;
  signal?: NodeJS.Signals;
  error?: string;
  startedAt: number;
  endedAt?: number;
}

export interface ShellChangeEvent {
  type: "start" | "update" | "end";
  shell: ShellResult;
}

export type StartShellResult = ShellResult;

export interface ReadShellInput {
  requesterId: string;
  isAdmin: boolean;
  shellId: string;
  stdoutOffset?: number;
  stderrOffset?: number;
  maxBytes?: number;
}

export interface ShellStreamReadResult {
  data: string;
  startOffset: number;
  nextOffset: number;
  endOffset: number;
  dropped: boolean;
}

export interface ReadShellResult {
  shell: ShellResult;
  stdout: ShellStreamReadResult;
  stderr: ShellStreamReadResult;
}

export interface StopShellInput {
  requesterId: string;
  isAdmin: boolean;
  shellId: string;
}

export type StopShellResult = ShellResult;

export interface ListShellInput {
  requesterId: string;
  isAdmin: boolean;
}

export interface ListShellResult {
  shells: ShellResult[];
}

interface StreamBuffer {
  bytes: Buffer;
  startOffset: number;
  endOffset: number;
  decoder: StringDecoder;
  decoderEnded: boolean;
}

interface ShellRecord {
  shellId: string;
  ownerId: string;
  name?: string;
  toolCallId?: string;
  command: string;
  cwd: string;
  state: ShellState;
  pid?: number;
  exitCode?: number;
  signal?: NodeJS.Signals;
  error?: string;
  startedAt: number;
  endedAt?: number;
  child?: ChildProcess;
  signalError?: string;
  stdout: StreamBuffer;
  stderr: StreamBuffer;
  stopRequested: boolean;
  cancelKillTimer?: CancelScheduledTimer;
  cancelDrainTimer?: CancelScheduledTimer;
  cancelForceFinalizeTimer?: CancelScheduledTimer;
  terminal: Promise<void>;
  resolveTerminal: () => void;
  finalized: boolean;
  ownerEnded: boolean;
}

const EXITED_GROUP_PROBE_MS = 50;
const EXITED_GROUP_PROBES = 20;

export class ShellManager {
  private readonly records = new Map<string, ShellRecord>();
  private readonly changeListeners = new Set<(event: ShellChangeEvent) => void>();
  private readonly shell: string;
  private readonly shellArgs: readonly string[];
  private readonly bufferBytes: number;
  private readonly stopGraceMs: number;
  private readonly outputDrainMs: number;
  private readonly killFinalizeMs: number;
  private readonly completedRecordCap: number;
  private readonly scheduleTimer: ShellTimerScheduler;
  private readonly completedRecordIds: string[] = [];
  private readonly pendingByOwner = new Map<string, Map<string, ShellResult>>();
  private readonly acknowledgedCompletions = new Set<string>();
  private disposed = false;
  private disposePromise?: Promise<void>;

  constructor(options: ShellManagerOptions = {}) {
    this.shell = requireNonEmpty(options.shell ?? process.env.SHELL ?? "/bin/sh", "shell");
    this.shellArgs = options.shellArgs ? [...options.shellArgs] : ["-c"];
    for (const argument of this.shellArgs) requireString(argument, "shellArgs entry");
    this.bufferBytes = boundedInteger(
      options.bufferBytes ?? DEFAULT_BUFFER_BYTES,
      "bufferBytes",
      4,
      16 * DEFAULT_BUFFER_BYTES,
    );
    this.stopGraceMs = boundedInteger(
      options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS,
      "stopGraceMs",
      0,
      60_000,
    );
    this.outputDrainMs = boundedInteger(
      options.outputDrainMs ?? DEFAULT_OUTPUT_DRAIN_MS,
      "outputDrainMs",
      0,
      60_000,
    );
    this.killFinalizeMs = boundedInteger(
      options.killFinalizeMs ?? DEFAULT_KILL_FINALIZE_MS,
      "killFinalizeMs",
      0,
      60_000,
    );
    this.completedRecordCap = boundedInteger(
      options.completedRecordCap ?? DEFAULT_COMPLETED_RECORD_CAP,
      "completedRecordCap",
      0,
      10_000,
    );
    this.scheduleTimer = options.scheduleTimer ?? scheduleUnrefTimeout;
  }

  onChange(listener: (event: ShellChangeEvent) => void): () => void {
    this.changeListeners.add(listener);
    let subscribed = true;
    return () => {
      if (!subscribed) return;
      subscribed = false;
      this.changeListeners.delete(listener);
    };
  }

  pendingCompletions(ownerId: string): ShellResult[] {
    return [...(this.pendingByOwner.get(ownerId)?.values() ?? [])].map((shell) => ({ ...shell }));
  }

  hasRunning(ownerId: string): boolean {
    for (const record of this.records.values()) {
      if (record.ownerId === ownerId && record.state === "running") return true;
    }
    return false;
  }

  isCompletionAcknowledged(shell: ShellResult): boolean {
    return this.acknowledgedCompletions.has(`${shell.shellId}:${shell.endedAt}`);
  }

  acknowledgeCompletion(shell: ShellResult): void {
    const pending = this.pendingByOwner.get(shell.ownerId);
    const stored = pending?.get(shell.shellId);
    if (stored && stored.endedAt !== shell.endedAt) return;
    this.acknowledgedCompletions.add(`${shell.shellId}:${shell.endedAt}`);
    pending?.delete(shell.shellId);
    if (pending?.size === 0) this.pendingByOwner.delete(shell.ownerId);
    this.evictCompletedRecords();
  }

  start(input: StartShellInput): StartShellResult {
    if (this.disposed) throw new Error("ShellManager has been disposed");
    const ownerId = requireNonEmpty(input.ownerId, "ownerId");
    const command = requireNonEmpty(input.command, "command");
    const cwd = requireNonEmpty(input.cwd, "cwd");
    const name = input.name === undefined ? undefined : requireNonEmpty(input.name, "name");
    const toolCallId =
      input.toolCallId === undefined ? undefined : requireNonEmpty(input.toolCallId, "toolCallId");
    let cwdStat: ReturnType<typeof statSync>;
    try {
      cwdStat = statSync(cwd);
    } catch (error) {
      throw new Error(`cwd is not an existing directory: ${cwd}`, { cause: error });
    }
    if (!cwdStat.isDirectory()) throw new Error(`cwd is not an existing directory: ${cwd}`);

    let shellId = randomUUID();
    while (this.records.has(shellId)) shellId = randomUUID();

    let resolveTerminal = () => {};
    const terminal = new Promise<void>((resolve) => {
      resolveTerminal = resolve;
    });
    const record: ShellRecord = {
      shellId,
      ownerId,
      command,
      cwd,
      state: "running",
      startedAt: Date.now(),
      stdout: createStreamBuffer(),
      stderr: createStreamBuffer(),
      stopRequested: false,
      terminal,
      resolveTerminal,
      finalized: false,
      ownerEnded: false,
    };
    if (name !== undefined) record.name = name;
    if (toolCallId !== undefined) record.toolCallId = toolCallId;
    this.records.set(shellId, record);

    try {
      const child = spawn(this.shell, [...this.shellArgs, command], {
        cwd,
        env: { ...process.env, ...input.env },
        detached: true,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      });
      record.child = child;
      if (child.pid !== undefined) record.pid = child.pid;

      child.stdout?.on("data", (chunk: Buffer) => {
        this.appendOutput(record.stdout, chunk);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        this.appendOutput(record.stderr, chunk);
      });
      child.once("error", (error) => {
        record.error = error.message;
      });
      child.once("exit", (code, signal) => {
        if (code !== null) record.exitCode = code;
        if (signal !== null) record.signal = signal;
        this.beginOutputDrain(record);
      });
      child.once("close", (code, signal) => {
        if (code !== null) record.exitCode = code;
        if (signal !== null) record.signal = signal;
        this.finalize(record);
      });
      this.emitChange("start", record);
    } catch (error) {
      record.error = String(error);
      this.emitChange("start", record);
      this.finalize(record);
    }

    return snapshot(record);
  }

  read(input: ReadShellInput): ReadShellResult {
    const record = this.authorizedRecord(input.requesterId, input.isAdmin, input.shellId);
    const maxBytes = boundedInteger(
      input.maxBytes ?? DEFAULT_READ_BYTES,
      "max_bytes",
      1,
      MAX_READ_BYTES,
    );
    const stdoutOffset = optionalOffset(input.stdoutOffset, "stdout_offset");
    const stderrOffset = optionalOffset(input.stderrOffset, "stderr_offset");
    return {
      shell: snapshot(record),
      stdout: readStream(record.stdout, stdoutOffset, maxBytes),
      stderr: readStream(record.stderr, stderrOffset, maxBytes),
    };
  }

  async stop(input: StopShellInput): Promise<StopShellResult> {
    const record = this.authorizedRecord(input.requesterId, input.isAdmin, input.shellId);
    await this.stopRecord(record);
    return snapshot(record);
  }

  list(input: ListShellInput): ListShellResult {
    const requesterId = requireNonEmpty(input.requesterId, "requesterId");
    requireBoolean(input.isAdmin, "isAdmin");
    const shells: ShellResult[] = [];
    for (const record of this.records.values()) {
      if (input.isAdmin || record.ownerId === requesterId) shells.push(snapshot(record));
    }
    shells.sort((left, right) => left.startedAt - right.startedAt);
    return { shells };
  }

  toolCallIdOf(shellId: string): string | null {
    return this.records.get(shellId)?.toolCallId ?? null;
  }

  async cleanupOwner(ownerId: string): Promise<void> {
    const validOwnerId = requireNonEmpty(ownerId, "ownerId");
    const owned = [...this.records.values()].filter((record) => record.ownerId === validOwnerId);
    for (const record of owned) record.ownerEnded = true;
    await Promise.all(owned.map((record) => this.stopRecord(record)));
    this.evictCompletedRecords();
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    this.disposePromise = Promise.all(
      [...this.records.values()].map((record) => this.stopRecord(record)),
    ).then(() => {
      this.changeListeners.clear();
    });
    return this.disposePromise;
  }

  private authorizedRecord(requesterId: string, isAdmin: boolean, shellId: string): ShellRecord {
    const validRequesterId = requireNonEmpty(requesterId, "requesterId");
    requireBoolean(isAdmin, "isAdmin");
    const validShellId = requireNonEmpty(shellId, "shell_id");
    const record = this.records.get(validShellId);
    if (!record) throw new Error(`Shell not found: ${validShellId}`);
    if (!isAdmin && record.ownerId !== validRequesterId) {
      throw new Error(`Access denied for shell: ${validShellId}`);
    }
    return record;
  }

  private appendOutput(stream: StreamBuffer, chunk: Buffer): void {
    if (stream.decoderEnded) return;
    const decoded = stream.decoder.write(chunk);
    if (decoded.length === 0) return;
    const added = Buffer.from(decoded, "utf8");
    stream.bytes = stream.bytes.length === 0 ? added : Buffer.concat([stream.bytes, added]);
    stream.endOffset += added.length;
    if (stream.bytes.length <= this.bufferBytes) return;

    let remove = stream.bytes.length - this.bufferBytes;
    while (remove < stream.bytes.length && isUtf8Continuation(stream.bytes[remove])) remove += 1;
    stream.bytes = stream.bytes.subarray(remove);
    stream.startOffset += remove;
  }

  private flushDecoder(stream: StreamBuffer): void {
    if (stream.decoderEnded) return;
    const tail = stream.decoder.end();
    stream.decoderEnded = true;
    if (tail.length === 0) return;
    const added = Buffer.from(tail, "utf8");
    stream.bytes = stream.bytes.length === 0 ? added : Buffer.concat([stream.bytes, added]);
    stream.endOffset += added.length;
    if (stream.bytes.length <= this.bufferBytes) return;

    let remove = stream.bytes.length - this.bufferBytes;
    while (remove < stream.bytes.length && isUtf8Continuation(stream.bytes[remove])) remove += 1;
    stream.bytes = stream.bytes.subarray(remove);
    stream.startOffset += remove;
  }

  private finalize(record: ShellRecord): void {
    if (record.finalized) return;
    record.finalized = true;
    record.cancelKillTimer?.();
    record.cancelDrainTimer?.();
    record.cancelForceFinalizeTimer?.();
    const failure = sendSignal(record, "SIGKILL");
    const mayHaveExited = process.platform === "darwin" && errorCode(failure) === "EPERM";
    if (failure && !mayHaveExited) this.noteSignalFailure(record, "SIGKILL", failure);
    const child = record.child;
    child?.stdout?.removeAllListeners();
    child?.stderr?.removeAllListeners();
    child?.removeAllListeners();
    record.child = undefined;
    if (failure && mayHaveExited) this.settleOnceGroupExits(record, failure, EXITED_GROUP_PROBES);
    else this.settle(record);
  }

  private settleOnceGroupExits(record: ShellRecord, failure: Error, probesLeft: number): void {
    setTimeout(() => {
      const stillPresent = probeGroup(record) !== "absent";
      if (stillPresent && probesLeft > 1) {
        this.settleOnceGroupExits(record, failure, probesLeft - 1);
        return;
      }
      if (stillPresent) this.noteSignalFailure(record, "SIGKILL", failure);
      this.settle(record);
    }, EXITED_GROUP_PROBE_MS);
  }

  private settle(record: ShellRecord): void {
    this.flushDecoder(record.stdout);
    this.flushDecoder(record.stderr);
    record.endedAt = Date.now();
    if (record.error || (!record.stopRequested && record.signalError)) record.state = "failed";
    else if (record.stopRequested) record.state = "stopped";
    else record.state = "exited";

    const pending = this.pendingByOwner.get(record.ownerId) ?? new Map<string, ShellResult>();
    pending.set(record.shellId, snapshot(record));
    this.pendingByOwner.set(record.ownerId, pending);
    this.emitChange("end", record);
    record.resolveTerminal();
    this.completedRecordIds.push(record.shellId);
    this.evictCompletedRecords();
  }

  private beginOutputDrain(record: ShellRecord): void {
    if (record.finalized || record.cancelDrainTimer) return;
    record.cancelDrainTimer = this.scheduleTimer(() => {
      this.forceFinalize(record);
    }, this.outputDrainMs);
  }

  private forceFinalize(record: ShellRecord): void {
    if (record.finalized) return;
    record.child?.stdout?.destroy();
    record.child?.stderr?.destroy();
    this.finalize(record);
  }

  private evictCompletedRecords(): void {
    for (let index = 0; this.completedRecordIds.length > this.completedRecordCap;) {
      const shellId = this.completedRecordIds[index];
      if (shellId === undefined) break;
      const record = this.records.get(shellId);
      const pending = record && this.pendingByOwner.get(record.ownerId);
      if (pending?.has(shellId) && !record?.ownerEnded) {
        index += 1;
        continue;
      }
      pending?.delete(shellId);
      if (record && pending?.size === 0) this.pendingByOwner.delete(record.ownerId);
      this.completedRecordIds.splice(index, 1);
      this.records.delete(shellId);
    }
  }

  private async stopRecord(record: ShellRecord): Promise<void> {
    if (!record.finalized && !record.stopRequested) {
      record.stopRequested = true;
      this.emitChange("update", record);
      this.signalRecord(record, "SIGTERM");
      if (!record.finalized) {
        record.cancelKillTimer = this.scheduleTimer(() => {
          if (record.finalized) return;
          this.signalRecord(record, "SIGKILL");
          record.cancelForceFinalizeTimer = this.scheduleTimer(() => {
            this.forceFinalize(record);
          }, this.killFinalizeMs);
        }, this.stopGraceMs);
      }
    }
    await record.terminal;
  }

  private signalRecord(record: ShellRecord, signal: NodeJS.Signals): void {
    const failure = sendSignal(record, signal);
    if (failure) this.noteSignalFailure(record, signal, failure);
  }

  private noteSignalFailure(record: ShellRecord, signal: NodeJS.Signals, failure: Error): void {
    record.signalError ??= `Failed to send ${signal}: ${failure.message}`;
    record.child?.kill(signal);
  }

  private emitChange(type: ShellChangeEvent["type"], record: ShellRecord): void {
    const event: ShellChangeEvent = { type, shell: snapshot(record) };
    const listeners: ((event: ShellChangeEvent) => void)[] = [];
    for (const listener of this.changeListeners) listeners.push(listener);
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {}
    }
  }
}

function sendSignal(record: ShellRecord, signal: NodeJS.Signals): Error | undefined {
  const outcome = signalGroup(record, signal);
  return outcome instanceof Error ? outcome : undefined;
}

function probeGroup(record: ShellRecord): "present" | "absent" | "not-permitted" {
  const outcome = signalGroup(record, 0);
  return outcome instanceof Error ? "not-permitted" : outcome;
}

function signalGroup(
  record: ShellRecord,
  signal: NodeJS.Signals | 0,
): "present" | "absent" | Error {
  if (record.pid === undefined) return "absent";
  try {
    if (process.platform === "win32") record.child?.kill(signal);
    else process.kill(-record.pid, signal);
    return "present";
  } catch (cause) {
    if (errorCode(cause) === "ESRCH") return "absent";
    return cause instanceof Error ? cause : new Error(errorMessage(cause));
  }
}

function scheduleUnrefTimeout(callback: () => void, delayMs: number): CancelScheduledTimer {
  const timer = setTimeout(callback, delayMs);
  timer.unref();
  return () => {
    clearTimeout(timer);
  };
}

function createStreamBuffer(): StreamBuffer {
  return {
    bytes: Buffer.alloc(0),
    startOffset: 0,
    endOffset: 0,
    decoder: new StringDecoder("utf8"),
    decoderEnded: false,
  };
}

function readStream(
  stream: StreamBuffer,
  requestedOffset: number | undefined,
  maxBytes: number,
): ShellStreamReadResult {
  const requested = requestedOffset ?? stream.startOffset;
  const dropped = requested < stream.startOffset;
  let absoluteStart = Math.max(stream.startOffset, Math.min(requested, stream.endOffset));
  let relativeStart = absoluteStart - stream.startOffset;
  while (relativeStart < stream.bytes.length && isUtf8Continuation(stream.bytes[relativeStart])) {
    relativeStart += 1;
    absoluteStart += 1;
  }

  let relativeEnd = Math.min(stream.bytes.length, relativeStart + maxBytes);
  while (relativeEnd > relativeStart && isUtf8Continuation(stream.bytes[relativeEnd])) {
    relativeEnd -= 1;
  }
  if (relativeEnd === relativeStart && relativeStart < stream.bytes.length) {
    relativeEnd += 1;
    while (relativeEnd < stream.bytes.length && isUtf8Continuation(stream.bytes[relativeEnd])) {
      relativeEnd += 1;
    }
  }

  const decoder = new StringDecoder("utf8");
  const data = decoder.end(stream.bytes.subarray(relativeStart, relativeEnd));
  return {
    data,
    startOffset: absoluteStart,
    nextOffset: stream.startOffset + relativeEnd,
    endOffset: stream.endOffset,
    dropped,
  };
}

function snapshot(record: ShellRecord): ShellResult {
  const result: ShellResult = {
    shellId: record.shellId,
    ownerId: record.ownerId,
    command: record.command,
    cwd: record.cwd,
    state: record.state,
    startedAt: record.startedAt,
  };
  if (record.name !== undefined) result.name = record.name;
  if (record.pid !== undefined) result.pid = record.pid;
  if (record.exitCode !== undefined) result.exitCode = record.exitCode;
  if (record.signal !== undefined) result.signal = record.signal;
  const error = record.error ?? record.signalError;
  if (error !== undefined) result.error = error;
  if (record.endedAt !== undefined) result.endedAt = record.endedAt;
  return result;
}

function optionalOffset(value: number | undefined, field: string): number | undefined {
  if (value === undefined) return undefined;
  return boundedInteger(value, field, 0, Number.MAX_SAFE_INTEGER);
}

function boundedInteger(value: number, field: string, minimum: number, maximum: number): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${field} must be an integer from ${minimum} through ${maximum}`);
  }
  return value;
}

function requireString(value: string, field: string): string {
  if (Object.prototype.toString.call(value) !== "[object String]" || value.includes("\0")) {
    throw new Error(`${field} must be a string without NUL bytes`);
  }
  return value;
}

function requireNonEmpty(value: string, field: string): string {
  const stringValue = requireString(value, field);
  if (stringValue.trim().length === 0) throw new Error(`${field} must not be empty`);
  return stringValue;
}

function requireBoolean(value: boolean, field: string): void {
  if (!isBoolean(value)) throw new Error(`${field} must be a boolean`);
}

function isUtf8Continuation(byte: number | undefined): boolean {
  return byte !== undefined && (byte & 0xc0) === 0x80;
}
