import { parseJsonValue } from "@choco-pi/shared/json";
import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import { stringValue } from "@choco-pi/shared/value-guards";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { nodeExecutable } from "@choco-pi/shared/node-runtime";

import { parseArgvDescriptor } from "../argv-descriptor.ts";
import { getFlagName } from "../argv-grammar.ts";
import { needsManagedSession } from "../command-policy.ts";
import { isCloseCommand } from "../command-taxonomy.ts";
import { LAUNCH_SCOPED_FLAGS, MANAGED_RESTORE_INCOMPATIBLE_FLAGS } from "../launch-scoped-flags.ts";
import {
  type CompilationResult,
  type InputRecord,
  isBoolean,
  isInputRecord,
  isNumber,
  isString,
  isStringArray,
} from "./shared.ts";
import { validateToolArgs } from "../runtime.ts";
import { classifyAgentBrowserDiagnostic } from "../results/categories.ts";
import { parseAgentBrowserDiagnostic } from "../results/presentation/errors.ts";
import {
  toModelVisibleData,
  toSnakeCaseKeys,
  type ToolOutputValue,
} from "../results/tool-output-keys.ts";
import type {
  AgentBrowserDiagnostic,
  AgentBrowserFailureCategory,
  AgentBrowserNextAction,
  AgentBrowserResultCategory,
  AgentBrowserSuccessCategory,
} from "../results/contracts.ts";
import { AGENT_BROWSER_SCRIPT_CODE_MAX_BYTES } from "./types.ts";

export { AGENT_BROWSER_SCRIPT_CODE_MAX_BYTES } from "./types.ts";
export const AGENT_BROWSER_SCRIPT_DEFAULT_TIMEOUT_MS = 120_000;
export const AGENT_BROWSER_SCRIPT_NAMESPACE = "";
export const AGENT_BROWSER_SCRIPT_MAX_TIMEOUT_MS = 300_000;
export const AGENT_BROWSER_SCRIPT_MAX_CALLS = 25;
export const AGENT_BROWSER_SCRIPT_FINAL_OUTPUT_MAX_BYTES = 64 * 1_024;
export const AGENT_BROWSER_SCRIPT_IPC_MESSAGE_MAX_BYTES = 1 * 1_024 * 1_024;
export const AGENT_BROWSER_SCRIPT_IPC_CUMULATIVE_MAX_BYTES = 8 * 1_024 * 1_024;
export const AGENT_BROWSER_SCRIPT_SPILL_MAX_BYTES = 512 * 1_024;

function findPackageRoot(startDir: string): string {
  let currentDir = startDir;
  for (;;) {
    if (existsSync(join(currentDir, "package.json"))) return currentDir;
    const parentDir = dirname(currentDir);
    if (parentDir === currentDir)
      throw new Error("Unable to resolve the pi-agent-browser-native package root.");
    currentDir = parentDir;
  }
}

function resolveScriptWorkerPath(): string {
  const workerPath = join(
    findPackageRoot(dirname(fileURLToPath(import.meta.url))),
    "extensions",
    "agent-browser",
    "script-worker.ts",
  );
  if (!existsSync(workerPath))
    throw new Error("TypeScript script worker is missing; reinstall choco-pi-agent-browser.");
  return workerPath;
}

const SCRIPT_SESSION_NAME_PATTERN =
  /^piab-script-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SCRIPT_ALLOWED_LAUNCH_FLAG = "--allowed-domains";
const SCRIPT_FORBIDDEN_COMMANDS = new Set([
  "attach",
  "auth",
  "batch",
  "connect",
  "script",
  "session",
  "state",
]);
const SCRIPT_FORBIDDEN_FLAGS = new Set<string>([
  ...LAUNCH_SCOPED_FLAGS.filter((flag) => flag !== SCRIPT_ALLOWED_LAUNCH_FLAG),
  ...MANAGED_RESTORE_INCOMPATIBLE_FLAGS.filter((flag) => flag !== SCRIPT_ALLOWED_LAUNCH_FLAG),
  "--namespace",
  "--session",
]);

export interface CompiledAgentBrowserScript {
  code: string;
}

export interface AgentBrowserScriptBrowserParams {
  args: string[];
  stdin?: string;
  timeoutMs?: number;
}

export interface AgentBrowserScriptBrowserParamsValidation {
  error?: string;
  params?: AgentBrowserScriptBrowserParams;
  policyBlocked?: boolean;
}

export interface AgentBrowserScriptBrowserEnvelope {
  data: unknown;
  details?: object;
  diagnostic?: AgentBrowserDiagnostic;
  error?: string;
  failureCategory?: AgentBrowserFailureCategory;
  nextActions?: AgentBrowserNextAction[];
  ok: boolean;
  resultCategory: AgentBrowserResultCategory;
  successCategory?: AgentBrowserSuccessCategory;
  summary: string;
  text: string;
}

export interface AgentBrowserScriptStepSummary {
  failureCategory?: AgentBrowserFailureCategory;
  index: number;
  ok: boolean;
  resultCategory: AgentBrowserResultCategory;
  successCategory?: AgentBrowserSuccessCategory;
  summary: string;
}

export interface AgentBrowserScriptRunResult {
  aborted?: boolean;
  callCount: number;
  data?: unknown;
  emitCount: number;
  error?: string;
  failureCategory?: AgentBrowserFailureCategory;
  ok: boolean;
  rejectedCallCount: number;
  steps: AgentBrowserScriptStepSummary[];
  timedOut?: boolean;
}

export interface RunAgentBrowserScriptOptions {
  beforeFirstCall?: () => void;
  code: string;
  dispatch: (
    params: AgentBrowserScriptBrowserParams,
    signal: AbortSignal,
  ) => Promise<AgentBrowserScriptBrowserEnvelope>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

type ScriptChildMessage =
  | { type: "ready" }
  | { id: number; params: unknown; type: "call" }
  | { type: "emit"; value: unknown }
  | {
      error?: { message?: InputRecord[string]; name?: InputRecord[string] };
      hasValue?: boolean;
      type: "complete";
      value?: unknown;
    };

type ScriptParentMessage =
  | { code: string; type: "start" }
  | { envelope: AgentBrowserScriptBrowserEnvelopeView; id: number; type: "response" };

export interface AgentBrowserScriptBrowserEnvelopeView {
  data: AgentBrowserScriptBrowserEnvelope["data"];
  details: AgentBrowserScriptBrowserEnvelope["details"] | ToolOutputValue;
  diagnostic: AgentBrowserScriptBrowserEnvelope["diagnostic"] | ToolOutputValue;
  error: string | undefined;
  failure_category: AgentBrowserFailureCategory | undefined;
  next_actions: AgentBrowserScriptBrowserEnvelope["nextActions"] | ToolOutputValue;
  ok: boolean;
  result_category: AgentBrowserResultCategory;
  success_category: AgentBrowserSuccessCategory | undefined;
  summary: string;
  text: string;
}

export function toScriptBrowserEnvelopeView(
  envelope: AgentBrowserScriptBrowserEnvelope,
): AgentBrowserScriptBrowserEnvelopeView {
  return {
    data: toModelVisibleData(envelope.data),
    details: toSnakeCaseKeys(envelope.details),
    diagnostic: toSnakeCaseKeys(envelope.diagnostic),
    error: envelope.error,
    failure_category: envelope.failureCategory,
    next_actions: toSnakeCaseKeys(envelope.nextActions),
    ok: envelope.ok,
    result_category: envelope.resultCategory,
    success_category: envelope.successCategory,
    summary: envelope.summary,
    text: envelope.text,
  };
}

export function compileAgentBrowserScript(
  input: RuntimeValue,
): CompilationResult<CompiledAgentBrowserScript> {
  if (!isString(input)) return { error: "script must be a string." };
  const bytes = Buffer.byteLength(input, "utf8");
  return bytes > AGENT_BROWSER_SCRIPT_CODE_MAX_BYTES
    ? { error: `script must be ${AGENT_BROWSER_SCRIPT_CODE_MAX_BYTES} bytes or less.` }
    : { compiled: { code: input } };
}

export function createAgentBrowserScriptSessionName(): string {
  return `piab-script-${randomUUID()}`;
}

export function createAgentBrowserScriptCloseArgs(sessionName: string): string[] {
  return ["--namespace", AGENT_BROWSER_SCRIPT_NAMESPACE, "--session", sessionName, "close"];
}

export function isAgentBrowserScriptSessionName<Value>(value: Value): value is Value & string {
  return isString(value) && SCRIPT_SESSION_NAME_PATTERN.test(value);
}

function getScriptCallPolicyError(args: string[]): string | undefined {
  const descriptor = parseArgvDescriptor(args);
  const command = descriptor.commandInfo.command;
  if (!command) return "script browser call args must contain an agent-browser command.";
  if (isCloseCommand(command))
    return "script browser calls cannot close, quit, or exit their isolated session.";
  if (SCRIPT_FORBIDDEN_COMMANDS.has(command)) return `script browser calls cannot use ${command}.`;
  if (!needsManagedSession(descriptor))
    return `script browser calls cannot use sessionless/local command ${command}.`;
  for (const token of args) {
    const flag = getFlagName(token);
    if (SCRIPT_FORBIDDEN_FLAGS.has(flag)) {
      return `script browser calls cannot use ${flag}; the parent owns the isolated session identity and launch policy.`;
    }
  }
  return undefined;
}

export function validateAgentBrowserScriptBrowserParams(
  input: RuntimeValue,
): AgentBrowserScriptBrowserParamsValidation {
  if (!isInputRecord(input)) return { error: "script browser(params) requires an object." };
  const unsupportedField = Object.keys(input).find(
    (field) => !["args", "stdin", "timeout_ms"].includes(field),
  );
  if (unsupportedField)
    return {
      error: `script browser(params) does not support ${unsupportedField}; use only args, stdin, and timeout_ms.`,
    };
  if (!isStringArray(input.args) || input.args.length === 0) {
    return { error: "script browser(params).args must be a non-empty string array." };
  }
  if (input.stdin !== undefined && !isString(input.stdin)) {
    return { error: "script browser(params).stdin must be a string when provided." };
  }
  if (
    input.timeout_ms !== undefined &&
    (!isNumber(input.timeout_ms) ||
      !Number.isSafeInteger(input.timeout_ms) ||
      input.timeout_ms <= 0)
  ) {
    return { error: "script browser(params).timeout_ms must be a positive integer when provided." };
  }
  const params: AgentBrowserScriptBrowserParams = {
    args: input.args,
    stdin: isString(input.stdin) ? input.stdin : undefined,
    timeoutMs: isNumber(input.timeout_ms) ? input.timeout_ms : undefined,
  };
  const policyError = getScriptCallPolicyError(params.args);
  if (policyError) return { error: policyError, policyBlocked: true };
  const validationError = validateToolArgs(params.args);
  return validationError ? { error: validationError } : { params };
}

function buildRejectedCallEnvelope(
  error: string,
  policyBlocked: boolean,
): AgentBrowserScriptBrowserEnvelope {
  const failureCategory = policyBlocked ? "policy-blocked" : "validation-error";
  const diagnostic = classifyAgentBrowserDiagnostic({
    command: "script",
    errorText: error,
    failureCategory,
  });
  return {
    data: null,
    details: {
      diagnostic,
      failureCategory,
      resultCategory: "failure",
    },
    diagnostic,
    error,
    failureCategory,
    ok: false,
    resultCategory: "failure",
    summary: error,
    text: error,
  };
}

function normalizeBrowserEnvelope(
  value: AgentBrowserScriptBrowserEnvelope,
): AgentBrowserScriptBrowserEnvelope {
  if (
    !isInputRecord(value) ||
    !isBoolean(value.ok) ||
    !isString(value.text) ||
    !isString(value.summary) ||
    (value.resultCategory !== "success" && value.resultCategory !== "failure")
  ) {
    return buildRejectedCallEnvelope(
      "The ordinary agent_browser executor returned an invalid script envelope.",
      false,
    );
  }
  return {
    data: value.data ?? null,
    details: isInputRecord(value.details) ? value.details : undefined,
    diagnostic: parseAgentBrowserDiagnostic(value.diagnostic),
    error: isString(value.error) ? value.error : undefined,
    failureCategory: value.failureCategory,
    nextActions: Array.isArray(value.nextActions) ? value.nextActions : undefined,
    ok: value.ok,
    resultCategory: value.resultCategory,
    successCategory: value.successCategory,
    summary: value.summary,
    text: value.text,
  };
}

function buildStepSummary(
  index: number,
  envelope: AgentBrowserScriptBrowserEnvelope,
): AgentBrowserScriptStepSummary {
  return {
    failureCategory: envelope.failureCategory,
    index,
    ok: envelope.ok,
    resultCategory: envelope.resultCategory,
    successCategory: envelope.successCategory,
    summary: envelope.summary,
  };
}

function buildFailedRun(options: {
  aborted?: boolean;
  callCount: number;
  emitCount: number;
  error: string;
  failureCategory: AgentBrowserFailureCategory;
  rejectedCallCount: number;
  steps: AgentBrowserScriptStepSummary[];
  timedOut?: boolean;
}): AgentBrowserScriptRunResult {
  return { ...options, ok: false };
}

function describeScriptError(
  error: { message?: InputRecord[string]; name?: InputRecord[string] } | undefined,
): string {
  const rawName = stringValue(error?.name);
  const name = rawName !== undefined && rawName.length > 0 ? rawName.slice(0, 80) : "Error";
  const message =
    isString(error?.message) && error.message.length > 0
      ? error.message.replace(/[\r\n]+/g, " ").slice(0, 400)
      : "Script execution failed.";
  return `${name}: ${message}`;
}

function isScriptChildMessage<Value>(value: Value): value is Value & ScriptChildMessage {
  if (!isInputRecord(value) || !isString(value.type)) return false;
  if (value.type === "ready") return true;
  if (value.type === "call")
    return isNumber(value.id) && Number.isSafeInteger(value.id) && value.id > 0;
  if (value.type === "emit") return true;
  return value.type === "complete";
}

function waitForChildExit(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    child.once("exit", () => {
      resolve();
    });
    child.once("error", () => {
      resolve();
    });
  });
}

function terminateChild(child: ChildProcessWithoutNullStreams): NodeJS.Timeout {
  child.stdin.destroy();
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  return setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }, 250);
}

async function settleWithin(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    promise.catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    }),
  ]);
  if (timer) clearTimeout(timer);
}

function serializeFinalOutput(value: RuntimeValue): string | undefined {
  if (value === undefined) return undefined;
  return JSON.stringify(value);
}

type ScriptCallMessage = Extract<ScriptChildMessage, { type: "call" }>;
type ScriptCompleteMessage = Extract<ScriptChildMessage, { type: "complete" }>;
type ScriptEmitMessage = Extract<ScriptChildMessage, { type: "emit" }>;

interface ScriptFailureFlags {
  aborted?: boolean;
  timedOut?: boolean;
}

interface ScriptFailure {
  error: string;
  failureCategory: AgentBrowserFailureCategory;
}

interface ScriptRunPlan {
  timeoutMs: number;
  workerPath: string;
}

function buildPreflightFailure(
  error: string,
  failureCategory: AgentBrowserFailureCategory,
  flags: ScriptFailureFlags = {},
): AgentBrowserScriptRunResult {
  return buildFailedRun({
    ...flags,
    callCount: 0,
    emitCount: 0,
    error,
    failureCategory,
    rejectedCallCount: 0,
    steps: [],
  });
}

function isValidScriptTimeout(timeoutMs: number): boolean {
  return (
    Number.isSafeInteger(timeoutMs) &&
    timeoutMs > 0 &&
    timeoutMs <= AGENT_BROWSER_SCRIPT_MAX_TIMEOUT_MS
  );
}

function prepareScriptRun(
  options: RunAgentBrowserScriptOptions,
): ScriptRunPlan | AgentBrowserScriptRunResult {
  const compiled = compileAgentBrowserScript(options.code);
  if (compiled.error) return buildPreflightFailure(compiled.error, "validation-error");
  const timeoutMs = options.timeoutMs ?? AGENT_BROWSER_SCRIPT_DEFAULT_TIMEOUT_MS;
  if (!isValidScriptTimeout(timeoutMs)) {
    return buildPreflightFailure(
      `script timeout_ms must be between 1 and ${AGENT_BROWSER_SCRIPT_MAX_TIMEOUT_MS}.`,
      "validation-error",
    );
  }
  if (options.signal?.aborted) {
    return buildPreflightFailure("Script execution was aborted.", "aborted", { aborted: true });
  }
  try {
    return { timeoutMs, workerPath: resolveScriptWorkerPath() };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Compiled script worker is missing.";
    return buildPreflightFailure(message, "missing-binary");
  }
}

function spawnScriptWorker(workerPath: string): ChildProcessWithoutNullStreams {
  return spawn(
    nodeExecutable(),
    [
      "--permission",
      `--allow-fs-read=${workerPath}`,
      "--max-old-space-size=64",
      workerPath,
      String(AGENT_BROWSER_SCRIPT_IPC_MESSAGE_MAX_BYTES),
      String(AGENT_BROWSER_SCRIPT_IPC_CUMULATIVE_MAX_BYTES),
    ],
    {
      env: {},
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
}

function getFinalOutputError(data: RuntimeValue): string | undefined {
  let serialized: string | undefined;
  try {
    serialized = serializeFinalOutput(data);
  } catch {
    return "Final script output must be JSON-serializable.";
  }
  if (
    serialized !== undefined &&
    Buffer.byteLength(serialized, "utf8") > AGENT_BROWSER_SCRIPT_FINAL_OUTPUT_MAX_BYTES
  ) {
    return `Final script output exceeds ${AGENT_BROWSER_SCRIPT_FINAL_OUTPUT_MAX_BYTES} bytes.`;
  }
  return undefined;
}

class AgentBrowserScriptSandboxRun {
  private activeCallController: AbortController | undefined;
  private callCount = 0;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly childExit: Promise<void>;
  private cumulativeBytes = 0;
  private drainPromise = Promise.resolve();
  private draining = false;
  private readonly emissions: unknown[] = [];
  private leaseStarted = false;
  private readonly messages: ScriptChildMessage[] = [];
  private readonly options: RunAgentBrowserScriptOptions;
  private ready = false;
  private rejectedCallCount = 0;
  private resolveResult: (result: AgentBrowserScriptRunResult) => void = () => undefined;
  private readonly resultPromise: Promise<AgentBrowserScriptRunResult>;
  private stderrBytes = 0;
  private stdoutBuffer = Buffer.alloc(0);
  private readonly steps: AgentBrowserScriptStepSummary[] = [];
  private stopping = false;
  private timeout: NodeJS.Timeout | undefined;
  private readonly timeoutMs: number;

  constructor(
    options: RunAgentBrowserScriptOptions,
    child: ChildProcessWithoutNullStreams,
    timeoutMs: number,
  ) {
    this.options = options;
    this.child = child;
    this.timeoutMs = timeoutMs;
    child.stdin.on("error", () => undefined);
    this.resultPromise = new Promise<AgentBrowserScriptRunResult>((resolve) => {
      this.resolveResult = resolve;
    });
    this.childExit = waitForChildExit(child);
  }

  start(): Promise<AgentBrowserScriptRunResult> {
    this.options.signal?.addEventListener("abort", this.abortListener, { once: true });
    this.timeout = setTimeout(() => {
      void this.fail(
        `Script execution timed out after ${this.timeoutMs}ms.`,
        "timeout",
        { timedOut: true },
        true,
      );
    }, this.timeoutMs);
    this.child.stdout.on("data", (chunk: Buffer) => {
      this.handleStdout(chunk);
    });
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.handleStderr(chunk);
    });
    this.child.once("error", () => {
      if (!this.stopping)
        void this.fail("Unable to start the script sandbox.", "upstream-error", {}, true);
    });
    this.child.once("exit", () => {
      if (!this.stopping)
        void this.fail("Script sandbox exited before completion.", "upstream-error", {}, true);
    });
    return this.resultPromise;
  }

  private readonly abortListener = (): void => {
    void this.fail("Script execution was aborted.", "aborted", { aborted: true }, true);
  };

  private async sendParentMessage(message: ScriptParentMessage): Promise<void> {
    const line = `${JSON.stringify(message)}\n`;
    const bytes = Buffer.byteLength(line, "utf8");
    if (
      bytes > AGENT_BROWSER_SCRIPT_IPC_MESSAGE_MAX_BYTES ||
      this.cumulativeBytes + bytes > AGENT_BROWSER_SCRIPT_IPC_CUMULATIVE_MAX_BYTES
    ) {
      throw new Error("Script IPC limit exceeded.");
    }
    this.cumulativeBytes += bytes;
    await new Promise<void>((resolve, reject) => {
      this.child.stdin.write(line, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  private async finish(result: AgentBrowserScriptRunResult, waitForDrain: boolean): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    if (this.timeout) clearTimeout(this.timeout);
    this.options.signal?.removeEventListener("abort", this.abortListener);
    this.activeCallController?.abort();
    const killTimer = terminateChild(this.child);
    if (waitForDrain) await settleWithin(this.drainPromise, 5_000);
    await settleWithin(this.childExit, 1_000);
    clearTimeout(killTimer);
    this.resolveResult(result);
  }

  private fail(
    error: string,
    failureCategory: AgentBrowserFailureCategory,
    flags: ScriptFailureFlags = {},
    waitForDrain = false,
  ): Promise<void> {
    return this.finish(
      buildFailedRun({
        ...flags,
        callCount: this.callCount,
        emitCount: this.emissions.length,
        error,
        failureCategory,
        rejectedCallCount: this.rejectedCallCount,
        steps: this.steps,
      }),
      waitForDrain,
    );
  }

  private scheduleDrain(): void {
    if (this.draining || this.stopping) return;
    this.drainPromise = this.drainMessages();
  }

  private async drainMessages(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (!this.stopping && this.messages.length > 0) {
        const message = this.messages.shift();
        if (message) await this.handleMessage(message);
      }
    } finally {
      this.draining = false;
      if (!this.stopping && this.messages.length > 0) this.scheduleDrain();
    }
  }

  private handleMessage(message: ScriptChildMessage): Promise<void> {
    if (message.type === "ready") return this.handleReady();
    if (!this.ready) {
      return this.fail("Sandbox sent a message before it was ready.", "upstream-error");
    }
    if (message.type === "emit") return this.handleEmit(message);
    if (message.type === "complete") return this.handleComplete(message);
    return this.handleCall(message);
  }

  private async handleReady(): Promise<void> {
    if (this.ready) {
      await this.fail("Sandbox sent a duplicate ready message.", "upstream-error");
      return;
    }
    this.ready = true;
    try {
      await this.sendParentMessage({ code: this.options.code, type: "start" });
    } catch {
      await this.fail("Unable to start the script sandbox.", "upstream-error");
    }
  }

  private async handleEmit(message: ScriptEmitMessage): Promise<void> {
    if (!Object.hasOwn(message, "value")) {
      await this.fail(
        "emit(value) requires a JSON-serializable value; undefined and functions are not supported.",
        "validation-error",
      );
      return;
    }
    this.emissions.push(message.value);
  }

  private async handleComplete(message: ScriptCompleteMessage): Promise<void> {
    if (message.error) {
      await this.fail(describeScriptError(message.error), "script-error");
      return;
    }
    let data = message.hasValue ? message.value : undefined;
    if (this.emissions.length === 1) data = this.emissions[0];
    if (this.emissions.length > 1) data = this.emissions;
    const outputError = getFinalOutputError(data);
    if (outputError) {
      await this.fail(outputError, "validation-error");
      return;
    }
    await this.finish(
      {
        callCount: this.callCount,
        data,
        emitCount: this.emissions.length,
        ok: true,
        rejectedCallCount: this.rejectedCallCount,
        steps: this.steps,
      },
      false,
    );
  }

  private async handleCall(message: ScriptCallMessage): Promise<void> {
    this.callCount += 1;
    if (this.callCount > AGENT_BROWSER_SCRIPT_MAX_CALLS) {
      await this.fail(
        `Script browser call limit exceeded (${AGENT_BROWSER_SCRIPT_MAX_CALLS}).`,
        "validation-error",
      );
      return;
    }
    const envelope = await this.resolveCallEnvelope(message);
    if (!envelope) return;
    this.steps.push(buildStepSummary(this.callCount - 1, envelope));
    try {
      await this.sendParentMessage({
        envelope: toScriptBrowserEnvelopeView(envelope),
        id: message.id,
        type: "response",
      });
    } catch {
      await this.fail("Unable to return a browser result to the script sandbox.", "upstream-error");
    }
  }

  private async resolveCallEnvelope(
    message: ScriptCallMessage,
  ): Promise<AgentBrowserScriptBrowserEnvelope | undefined> {
    const validated = validateAgentBrowserScriptBrowserParams(message.params);
    if (!validated.params) {
      this.rejectedCallCount += 1;
      return buildRejectedCallEnvelope(
        validated.error ?? "Invalid script browser call.",
        validated.policyBlocked === true,
      );
    }
    if (!(await this.ensureLeaseStarted())) return undefined;
    const envelope = await this.dispatchCall(validated.params);
    return this.stopping ? undefined : envelope;
  }

  private async ensureLeaseStarted(): Promise<boolean> {
    if (this.leaseStarted) return true;
    try {
      this.options.beforeFirstCall?.();
      this.leaseStarted = true;
      return true;
    } catch {
      await this.fail("Unable to persist the isolated script session lease.", "upstream-error");
      return false;
    }
  }

  private async dispatchCall(
    params: AgentBrowserScriptBrowserParams,
  ): Promise<AgentBrowserScriptBrowserEnvelope> {
    this.activeCallController = new AbortController();
    try {
      return normalizeBrowserEnvelope(
        await this.options.dispatch(params, this.activeCallController.signal),
      );
    } catch {
      return buildRejectedCallEnvelope(
        "The ordinary agent_browser executor failed while dispatching this call.",
        false,
      );
    } finally {
      this.activeCallController = undefined;
    }
  }

  private handleStdout(chunk: Buffer): void {
    if (this.stopping) return;
    this.stdoutBuffer = Buffer.concat([this.stdoutBuffer, chunk]);
    if (this.stdoutBuffer.length > AGENT_BROWSER_SCRIPT_IPC_MESSAGE_MAX_BYTES) {
      void this.fail("Script IPC message limit exceeded.", "validation-error", {}, true);
      return;
    }
    const failure = this.consumeStdoutLines();
    if (failure) {
      void this.fail(failure.error, failure.failureCategory, {}, true);
      return;
    }
    this.scheduleDrain();
  }

  private consumeStdoutLines(): ScriptFailure | undefined {
    for (
      let newline = this.stdoutBuffer.indexOf(10);
      newline >= 0;
      newline = this.stdoutBuffer.indexOf(10)
    ) {
      const lineBuffer = this.stdoutBuffer.subarray(0, newline);
      this.stdoutBuffer = this.stdoutBuffer.subarray(newline + 1);
      const failure = this.acceptStdoutLine(lineBuffer);
      if (failure) return failure;
    }
    return undefined;
  }

  private acceptStdoutLine(lineBuffer: Buffer): ScriptFailure | undefined {
    const bytes = lineBuffer.length + 1;
    if (
      bytes > AGENT_BROWSER_SCRIPT_IPC_MESSAGE_MAX_BYTES ||
      this.cumulativeBytes + bytes > AGENT_BROWSER_SCRIPT_IPC_CUMULATIVE_MAX_BYTES
    ) {
      return { error: "Script IPC limit exceeded.", failureCategory: "validation-error" };
    }
    this.cumulativeBytes += bytes;
    try {
      const parsed = parseJsonValue(lineBuffer.toString("utf8"));
      if (!isScriptChildMessage(parsed)) throw new Error("invalid message");
      this.messages.push(parsed);
      return undefined;
    } catch {
      return {
        error: "Sandbox returned an invalid IPC message.",
        failureCategory: "upstream-error",
      };
    }
  }

  private handleStderr(chunk: Buffer): void {
    this.stderrBytes += chunk.length;
    if (this.stderrBytes > AGENT_BROWSER_SCRIPT_IPC_MESSAGE_MAX_BYTES && !this.stopping) {
      void this.fail("Sandbox stderr limit exceeded.", "upstream-error", {}, true);
    }
  }
}

export async function runAgentBrowserScript(
  options: RunAgentBrowserScriptOptions,
): Promise<AgentBrowserScriptRunResult> {
  const plan = prepareScriptRun(options);
  if (!("workerPath" in plan)) return plan;
  const run = new AgentBrowserScriptSandboxRun(
    options,
    spawnScriptWorker(plan.workerPath),
    plan.timeoutMs,
  );
  return run.start();
}
