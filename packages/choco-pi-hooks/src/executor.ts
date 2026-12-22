import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import { bool, compile, lit, map, obj, oneOf, opt, str, unknown } from "@earendil-works/pi-schema";
import { type JsonData, jsonObjectOf, parseJsonValue } from "@choco-pi/shared/json";
import type {
  CommandHook,
  HookHandler,
  HookInput,
  HookOutput,
  HttpHook,
  JsonObject,
  JsonValue,
  ModelHook,
  MergedHookResult,
} from "./types.ts";
import { isStringValue } from "./validation.ts";
import { DETACHED, superviseProcessGroup } from "./process-group.ts";

export interface ParsedHookOutput {
  output?: HookOutput;
  plainText?: string;
  validationError?: string;
}

export interface RawExecution {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  cancelled?: boolean;
}
export interface HookBackends {
  command?: (hook: CommandHook, input: HookInput, signal: AbortSignal) => Promise<RawExecution>;
  http?: (hook: HttpHook, input: HookInput, signal: AbortSignal) => Promise<RawExecution>;
  model?: (hook: ModelHook, input: HookInput, signal: AbortSignal) => Promise<RawExecution>;
  onAsyncResult?: (
    input: HookInput,
    result: MergedHookResult,
    rewake: boolean,
  ) => Promise<void> | void;
}

export const PROJECT_DIR_FIELD = "_claude_project_dir";
const SESSION_END_DEFAULT_MS = 1_500;
const SESSION_END_MAX_MS = 60_000;

function timeoutFor(handler: HookHandler, event: HookInput["hook_event_name"]): number {
  if (handler.timeout !== undefined) return handler.timeout * 1000;
  if (handler.type === "prompt") return 30_000;
  if (handler.type === "agent") return 60_000;
  if (event === "UserPromptSubmit") return 30_000;
  if (event === "PreModelSwitch" || event === "PostModelSwitch") return 30_000;
  if (event === "MessageDisplay") return 10_000;
  if (event === "SessionEnd") return SESSION_END_DEFAULT_MS;
  return 600_000;
}

function sessionEndOverrideMs(): number | undefined {
  const configured = Number(process.env.CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : undefined;
}

export function sessionEndBudget(handlers: HookHandler[]): number {
  const configured = handlers.flatMap((handler) =>
    handler.timeout === undefined ? [] : [handler.timeout * 1000],
  );
  return (
    sessionEndOverrideMs() ??
    Math.min(SESSION_END_MAX_MS, Math.max(SESSION_END_DEFAULT_MS, ...configured))
  );
}

export function sessionEndTimeouts(handlers: HookHandler[]): Map<HookHandler, number> {
  const override = sessionEndOverrideMs();
  const budget = sessionEndBudget(handlers);
  return new Map(
    handlers.map((handler) => [
      handler,
      Math.min(
        budget,
        handler.timeout === undefined
          ? (override ?? SESSION_END_DEFAULT_MS)
          : handler.timeout * 1000,
      ),
    ]),
  );
}

export function hookPayload(input: HookInput): string {
  const { [PROJECT_DIR_FIELD]: _projectDir, ...payload } = input;
  return JSON.stringify(payload);
}

function projectDirOf(input: HookInput): string {
  const projectDir = input[PROJECT_DIR_FIELD];
  return isStringValue(projectDir) && projectDir ? projectDir : input.cwd;
}

async function isDirectory(candidate: string): Promise<boolean> {
  try {
    return (await fs.stat(candidate)).isDirectory();
  } catch {
    return false;
  }
}

async function commandDirectory(input: HookInput): Promise<string> {
  for (const candidate of [input.cwd, projectDirOf(input), os.homedir()])
    if (candidate && (await isDirectory(candidate))) return candidate;
  return os.tmpdir();
}

export function substitute(value: JsonValue, input: JsonObject): JsonValue {
  if (isStringValue(value))
    return value.replace(/\$\{([^}]+)\}/g, (_whole, path: string) => {
      let cursor: JsonValue | undefined = input;
      for (const segment of path.split(".")) {
        if (segment === "__proto__" || segment === "prototype" || segment === "constructor")
          return "";
        if (!(cursor instanceof Object) || Array.isArray(cursor)) return "";
        cursor = cursor[segment];
      }
      return cursor === undefined || cursor instanceof Object
        ? JSON.stringify(cursor ?? "")
        : String(cursor);
    });
  if (Array.isArray(value)) return value.map((item) => substitute(item, input));
  if (value instanceof Object)
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        item === undefined ? undefined : substitute(item, input),
      ]),
    );
  return value;
}

const isStdinClosedCode = compile(
  obj(
    { code: oneOf(["EPIPE", "ECANCELED", "ENOTCONN", "ECONNRESET", "ERR_STREAM_DESTROYED"]) },
    { open: true },
  ),
).check;

function isStdinClosedByChild(error: Error): boolean {
  return isStdinClosedCode(error);
}

function runCommand(
  hook: CommandHook,
  input: HookInput,
  signal: AbortSignal,
): Promise<RawExecution> {
  const payload = hookPayload(input);
  const projectDir = projectDirOf(input);
  return commandDirectory(input).then((cwd) => {
    signal.throwIfAborted();
    return spawnCommand(hook, input, signal, payload, projectDir, cwd);
  });
}

function spawnCommand(
  hook: CommandHook,
  input: HookInput,
  signal: AbortSignal,
  payload: string,
  projectDir: string,
  cwd: string,
): Promise<RawExecution> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_PROJECT_DIR: projectDir };
    if (isStringValue(input._claude_env_file)) env.CLAUDE_ENV_FILE = input._claude_env_file;
    if (input.effort) env.CLAUDE_EFFORT = input.effort.level;
    const execForm = hook.args !== undefined;
    let command = hook.command.replaceAll("${CLAUDE_PROJECT_DIR}", projectDir);
    let args = hook.args?.map((arg) => arg.replaceAll("${CLAUDE_PROJECT_DIR}", projectDir));
    if (!execForm) {
      if (hook.shell === "powershell") {
        args = ["-NoProfile", "-Command", command];
        command = process.platform === "win32" ? "powershell.exe" : "pwsh";
      } else {
        args = ["-c", command];
        command = process.platform === "win32" ? "bash" : "sh";
      }
    }
    const child = spawn(command, args ?? [], {
      cwd,
      env,
      detached: DETACHED,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const stdinErrors = new Set<Error>();
    const settle = (exitCode: number) => {
      if (settled) return;
      settled = true;
      resolve({ exitCode, stdout, stderr });
    };
    superviseProcessGroup(child, signal, () => {
      settle(1);
    });
    const onStdinError = (error: Error | null | undefined) => {
      if (!error || settled || stdinErrors.has(error)) return;
      stdinErrors.add(error);
      if (isStdinClosedByChild(error)) return;
      stderr += `${stderr && !stderr.endsWith("\n") ? "\n" : ""}Hook stdin: ${error.message}\n`;
    };
    child.stdin.on("error", onStdinError);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      if (settled) return;
      stderr ||= error.message;
      settle(1);
    });
    child.on("close", (code) => {
      settle(code ?? 1);
    });
    child.stdin.write(payload, onStdinError);
    child.stdin.end();
  });
}

async function runHttp(
  hook: HttpHook,
  input: HookInput,
  signal: AbortSignal,
): Promise<RawExecution> {
  const allowed = new Set(hook.allowedEnvVars ?? []);
  const headers = Object.fromEntries(
    Object.entries(hook.headers ?? {}).map(([key, value]) => [
      key,
      value.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (_whole, name: string) =>
        allowed.has(name) ? (process.env[name] ?? "") : "",
      ),
    ]),
  );
  const response = await fetch(hook.url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: hookPayload(input),
    signal,
  });
  const stdout = await response.text();
  return {
    exitCode: response.ok ? 0 : 1,
    stdout,
    stderr: response.ok ? "" : `HTTP ${response.status}`,
  };
}

const OUTPUT_FIELDS = new Set([
  "continue",
  "stopReason",
  "suppressOutput",
  "systemMessage",
  "terminalSequence",
  "decision",
  "reason",
  "hookSpecificOutput",
]);

function parseJson(text: string): JsonData | undefined {
  try {
    return parseJsonValue(text);
  } catch {
    return undefined;
  }
}

function unparsedOutput(trimmed: string, stdout: string): ParsedHookOutput {
  const lines = trimmed.split(/\r?\n/).filter((line) => line.trim());
  const failure = { validationError: "hook output is not valid JSON" };
  if (lines.length < 2) return failure;
  const values: JsonData[] = [];
  for (const line of lines) {
    const parsed = parseJson(line);
    if (parsed === undefined) return failure;
    values.push(parsed);
  }
  const setsField = values.some((value) => {
    const record = jsonObjectOf(value);
    return record !== undefined && Object.keys(record).some((key) => OUTPUT_FIELDS.has(key));
  });
  return setsField
    ? { validationError: "print the hook output object with nothing else on stdout" }
    : { plainText: stdout };
}

const hookOutputValidator = compile(
  obj(
    {
      continue: opt(bool()),
      suppressOutput: opt(bool()),
      stopReason: opt(str()),
      systemMessage: opt(str()),
      terminalSequence: opt(str()),
      reason: opt(str()),
      decision: opt(lit("block")),
      hookSpecificOutput: opt(map(unknown())),
    },
    { open: true },
  ),
);

const NOT_AN_OBJECT = "hook output must be a JSON object";

const HOOK_OUTPUT_FIELD_MESSAGES: ReadonlyMap<string, string> = new Map([
  ["continue", "continue must be boolean"],
  ["suppressOutput", "suppressOutput must be boolean"],
  ["stopReason", "stopReason must be string"],
  ["systemMessage", "systemMessage must be string"],
  ["terminalSequence", "terminalSequence must be string"],
  ["reason", "reason must be string"],
  ["decision", 'decision must be "block"'],
  ["hookSpecificOutput", "hookSpecificOutput must be an object"],
]);

function hookOutputError(output: JsonObject): string {
  const [first] = hookOutputValidator.errors(output);
  const field = first?.path.split("/")[1];
  return (field === undefined ? undefined : HOOK_OUTPUT_FIELD_MESSAGES.get(field)) ?? NOT_AN_OBJECT;
}

export function parseOutput(stdout: string): ParsedHookOutput {
  const trimmed = stdout.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return { plainText: stdout };
  const parsed = parseJson(trimmed);
  if (parsed === undefined) return unparsedOutput(trimmed, stdout);
  const output = jsonObjectOf(parsed);
  if (output === undefined) return { validationError: NOT_AN_OBJECT };
  if (!hookOutputValidator.check(output)) return { validationError: hookOutputError(output) };
  return { output };
}

export function parseAsyncOutput(stdout: string): ParsedHookOutput {
  const whole = parseOutput(stdout);
  if (whole.output) return whole;
  for (const line of stdout.split(/\r?\n/).reverse()) {
    const candidate = line.trim();
    if (!candidate.startsWith("{") || !candidate.endsWith("}")) continue;
    const parsed = parseOutput(candidate);
    if (parsed.output) return parsed;
  }
  return whole;
}

function runsWithoutTimeout(handler: HookHandler): boolean {
  return handler.type === "command" && handler.async === true && handler.asyncRewake !== true;
}

type BackendStart =
  | { kind: "unavailable"; result: RawExecution }
  | { kind: "started"; execution: Promise<RawExecution> };

function unavailableBackend(stderr: string): BackendStart {
  return { kind: "unavailable", result: { exitCode: 1, stdout: "", stderr } };
}

function startBackend(
  handler: HookHandler,
  input: HookInput,
  backends: HookBackends,
  signal: AbortSignal,
): BackendStart {
  if (handler.type === "command")
    return { kind: "started", execution: (backends.command ?? runCommand)(handler, input, signal) };
  if (handler.type === "http")
    return { kind: "started", execution: (backends.http ?? runHttp)(handler, input, signal) };
  if (handler.type === "mcp_tool")
    return unavailableBackend(
      "MCP hook backend is unavailable: choco-pi uses Pi's built-in MCP, which exposes tool execution only inside tool calls; use a command hook instead",
    );
  if (!backends.model) return unavailableBackend(`${handler.type} hook backend is not configured`);
  const prompt = handler.prompt.includes("$ARGUMENTS")
    ? handler.prompt.replaceAll("$ARGUMENTS", hookPayload(input))
    : `${handler.prompt}\n${hookPayload(input)}`;
  return { kind: "started", execution: backends.model({ ...handler, prompt }, input, signal) };
}

function startTimeout(
  handler: HookHandler,
  input: HookInput,
  timeoutMs: number | undefined,
  controller: AbortController,
): ReturnType<typeof setTimeout> | undefined {
  if (runsWithoutTimeout(handler)) return undefined;
  return setTimeout(
    () => {
      controller.abort();
    },
    timeoutMs ?? timeoutFor(handler, input.hook_event_name),
  );
}

export async function executeHandler(
  handler: HookHandler,
  input: HookInput,
  backends: HookBackends = {},
  timeoutMs?: number,
  cancel?: AbortSignal,
): Promise<RawExecution> {
  const cancelled: RawExecution = { exitCode: 1, stdout: "", stderr: "", cancelled: true };
  if (cancel?.aborted) return cancelled;
  const controller = new AbortController();
  const onCancel = () => {
    controller.abort();
  };
  cancel?.addEventListener("abort", onCancel, { once: true });
  const timer = startTimeout(handler, input, timeoutMs, controller);
  try {
    const start = startBackend(handler, input, backends, controller.signal);
    if (start.kind === "unavailable") return start.result;
    const result = await start.execution;
    if (cancel?.aborted) return cancelled;
    return controller.signal.aborted ? { ...result, timedOut: true } : result;
  } catch (error) {
    if (cancel?.aborted) return cancelled;
    if (controller.signal.aborted)
      return { exitCode: 1, stdout: "", stderr: "Hook timed out", timedOut: true };
    return {
      exitCode: 1,
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
    cancel?.removeEventListener("abort", onCancel);
  }
}
