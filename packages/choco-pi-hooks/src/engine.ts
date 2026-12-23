import os from "node:os";
import {
  executeHandler,
  parseAsyncOutput,
  parseOutput,
  sessionEndTimeouts,
  type HookBackends,
  type RawExecution,
} from "./executor.ts";
import { matches } from "./matcher.ts";
import { modelOutput } from "./model-decision.ts";
import { isNumber } from "@choco-pi/shared/runtime-values";
import { isBooleanValue, isStringValue, parseRuntimeRecord, scalarText } from "./validation.ts";
import type {
  HookEventName,
  HookHandler,
  HookInput,
  HookInvocationResult,
  HookOutput,
  HookSource,
  JsonObject,
  JsonValue,
  MergedHookResult,
} from "./types.ts";

const EXIT_TWO_BLOCKS = new Set<HookEventName>([
  "PreToolUse",
  "UserPromptSubmit",
  "UserPromptExpansion",
  "Stop",
  "SubagentStop",
  "TeammateIdle",
  "TaskCreated",
  "TaskCompleted",
  "ConfigChange",
  "PostToolBatch",
  "PreCompact",
  "PreModelSwitch",
  "Elicitation",
  "ElicitationResult",
  "WorktreeCreate",
]);
const PLAIN_CONTEXT = new Set<HookEventName>([
  "UserPromptSubmit",
  "UserPromptExpansion",
  "SessionStart",
  "PostModelSwitch",
]);
const DECISION_BLOCKS = new Set<HookEventName>([
  "UserPromptSubmit",
  "UserPromptExpansion",
  "PostToolUse",
  "PostToolUseFailure",
  "PostToolBatch",
  "Stop",
  "SubagentStop",
  "ConfigChange",
  "PreCompact",
  "PreModelSwitch",
  "TaskCreated",
]);
const PERMISSION_ORDER = { allow: 0, ask: 1, defer: 2, deny: 3 } as const;
const DISCARDS_OUTPUT = new Set<HookEventName>([
  "StopFailure",
  "Setup",
  "InstructionsLoaded",
  "SessionEnd",
  "WorktreeRemove",
]);
const DISCARDS_MESSAGE = new Set<HookEventName>([
  "Notification",
  "PreCompact",
  "PostCompact",
  "ConfigChange",
  "WorktreeCreate",
  "MessageDisplay",
]);
const DISCARDS_CONTINUE = new Set<HookEventName>(["CwdChanged", "FileChanged", "DirectoryAdded"]);
const CONTINUATION_EVENTS = new Set<HookEventName>([
  "Stop",
  "SubagentStop",
  "TaskCompleted",
  "TeammateIdle",
]);
const TOOL_EVENTS = new Set<HookEventName>(["PreToolUse", "PostToolUse", "PostToolUseFailure"]);
const AFTER_TOOL_EVENTS = new Set<HookEventName>(["PostToolUse", "PostToolUseFailure"]);
const INTERRUPTED_TIMEOUT_MS = 5_000;
const SETTINGS_KINDS = new Set<HookSource["kind"]>(["managed", "user", "project", "local"]);
const MODEL_HANDLER_EVENTS = new Set<HookEventName>([
  "PermissionDenied",
  "PermissionRequest",
  "PostToolBatch",
  "PostToolUse",
  "PostToolUseFailure",
  "PreToolUse",
  "Stop",
  "SubagentStop",
  "TaskCompleted",
  "TaskCreated",
  "TeammateIdle",
  "UserPromptExpansion",
  "UserPromptSubmit",
]);

function supportsHandler(event: HookEventName, handler: HookHandler): boolean {
  if (event === "PermissionRequest" || event === "PermissionDenied") return false;
  if (event === "SessionStart" || event === "Setup")
    return handler.type === "command" || handler.type === "mcp_tool";
  if (handler.type === "prompt" || handler.type === "agent") return MODEL_HANDLER_EVENTS.has(event);
  return true;
}

function glob(pattern: string, value: string): boolean {
  const reachable = new Set([0]);
  for (const character of value) {
    const next = new Set<number>();
    for (const index of reachable) {
      if (pattern[index] === "*") {
        next.add(index);
        next.add(index + 1);
      } else if (pattern[index] === character) next.add(index + 1);
    }
    reachable.clear();
    for (const index of next) reachable.add(index);
  }
  for (const start of reachable) {
    let index = start;
    while (pattern[index] === "*") index++;
    if (index === pattern.length) return true;
  }
  return false;
}

function bashSubcommands(command: string): string[] {
  const nested = [
    ...[...command.matchAll(/\$\(([^()]*)\)/g)].map((found) => found[1] ?? ""),
    ...[...command.matchAll(/`([^`]*)`/g)].map((found) => found[1] ?? ""),
  ];
  return [command, ...nested]
    .flatMap((text) => text.split(/&&|\|\||;|\||\n/))
    .map((part) =>
      part.trim().replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S*)\s+)+/, ""),
    )
    .filter(Boolean);
}

function bashPatternMatches(pattern: string, subcommand: string): boolean {
  if (pattern.endsWith(":*")) {
    const prefix = pattern.slice(0, -2);
    return subcommand === prefix || subcommand.startsWith(`${prefix} `);
  }
  if (pattern.endsWith(" *") && subcommand === pattern.slice(0, -2)) return true;
  return glob(pattern, subcommand);
}

function matchesBash(pattern: string, command: string): boolean {
  if (!pattern || pattern === "*") return true;
  if (bashSubcommands(command).some((part) => bashPatternMatches(pattern, part))) return true;
  const words = pattern.replace(/:\*$/, "").trim().split(/\s+/);
  const specific = words.slice(1).some((word) => word !== "*");
  return specific && /\$\(|`|\$[A-Za-z_{]/.test(command);
}

function pathGlobRegex(pattern: string): RegExp {
  let source = "";
  for (let index = 0; index < pattern.length; index++) {
    const character = pattern[index] ?? "";
    if (character === "*" && pattern[index + 1] === "*") {
      index++;
      if (pattern[index + 1] === "/") {
        index++;
        source += "(?:.*/)?";
      } else source += ".*";
    } else if (character === "*") source += "[^/]*";
    else if (character === "?") source += "[^/]";
    else source += character.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`);
}

function matchesFilePath(pattern: string, filePath: string, cwd: string): boolean {
  if (!pattern || pattern === "*" || pattern === "**") return true;
  const absolute = filePath.replaceAll("\\", "/");
  const root = cwd.replaceAll("\\", "/").replace(/\/$/, "");
  const relative = absolute.startsWith(`${root}/`) ? absolute.slice(root.length + 1) : absolute;
  if (pattern.startsWith("//")) return pathGlobRegex(pattern.slice(1)).test(absolute);
  if (pattern.startsWith("~/"))
    return pathGlobRegex(`${os.homedir().replaceAll("\\", "/")}/${pattern.slice(2)}`).test(
      absolute,
    );
  const local = pattern.replace(/^\.?\//, "");
  if (!local.includes("/")) return pathGlobRegex(`**/${local}`).test(relative);
  return pathGlobRegex(local).test(relative);
}

const IF_RULE_EVENTS = new Set<HookEventName>([
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PermissionRequest",
  "PermissionDenied",
]);

function ruleToolMatches(ruleTool: string, toolName: string): boolean {
  if (ruleTool === toolName) return true;
  return (
    ruleTool.startsWith("mcp__") &&
    ruleTool.split("__").length === 2 &&
    toolName.startsWith(`${ruleTool}__`)
  );
}

function matchesToolInputPattern(pattern: string, toolName: string, input: HookInput): boolean {
  const toolRecord = parseRuntimeRecord(input.tool_input);
  if (!toolRecord) return pattern === "";
  if (isStringValue(toolRecord.command) && (toolName === "Bash" || toolName === "PowerShell"))
    return matchesBash(pattern, toolRecord.command);
  const filePath = toolRecord.file_path ?? toolRecord.path;
  if (isStringValue(filePath)) return matchesFilePath(pattern, filePath, input.cwd);
  return glob(pattern, scalarText(toolRecord.command));
}

export function matchesIf(
  rule: string | undefined,
  event: HookEventName,
  input: HookInput,
): boolean {
  if (!rule) return true;
  if (!IF_RULE_EVENTS.has(event)) return false;
  const toolName = scalarText(input.tool_name);
  const match = /^([^()]+)(?:\((.*)\))?$/.exec(rule);
  if (!match) return false;
  if (!ruleToolMatches((match[1] ?? "").trim(), toolName)) return false;
  const pattern = match[2];
  if (pattern === undefined) return true;
  return matchesToolInputPattern(pattern, toolName, input);
}

function validTerminalSequence(value: string): boolean {
  const allowedCodes = new Set(["0", "1", "2", "9", "99", "777"]);
  let index = 0;
  while (index < value.length) {
    if (value.charCodeAt(index) === 7) {
      index++;
      continue;
    }
    if (value.charCodeAt(index) !== 27 || value[index + 1] !== "]") return false;
    const separator = value.indexOf(";", index + 2);
    if (separator < 0 || !allowedCodes.has(value.slice(index + 2, separator))) return false;
    index = separator + 1;
    while (index < value.length) {
      if (value.charCodeAt(index) === 7) {
        index++;
        break;
      }
      if (value.charCodeAt(index) === 27 && value[index + 1] === "\\") {
        index += 2;
        break;
      }
      if (value.charCodeAt(index) === 27) return false;
      index++;
    }
  }
  return true;
}

function handlerKey(source: HookSource, handler: HookHandler): string {
  const scope = SETTINGS_KINDS.has(source.kind) ? "settings" : `${source.kind}:${source.id}`;
  return `${scope}:${JSON.stringify(handler)}`;
}

function handlerLabel(handler: HookHandler): string {
  if (handler.type === "command") return [handler.command, ...(handler.args ?? [])].join(" ");
  if (handler.type === "http") return handler.url;
  if (handler.type === "mcp_tool") return `${handler.server}:${handler.tool}`;
  return handler.type;
}

function missingHookFile(event: HookEventName, raw: RawExecution): boolean {
  return (
    (event === "Stop" || event === "SubagentStop" || event === "TaskCompleted") &&
    raw.exitCode === 2 &&
    !raw.stdout.trim() &&
    raw.stderr.includes("No such file or directory")
  );
}

type CommandHandler = Extract<HookHandler, { type: "command" }>;
type HookGroup = NonNullable<HookSource["hooks"][HookEventName]>[number];

interface HookJob {
  source: HookSource;
  handler: HookHandler;
  key: string;
}

interface JobCollection {
  event: HookEventName;
  input: HookInput;
  seen: Set<string>;
  jobs: HookJob[];
}

interface CompletionOrder {
  next: number;
}

interface RunLimits {
  timeouts: Map<HookHandler, number> | undefined;
  signal: AbortSignal | undefined;
}

function runLimits(
  event: HookEventName,
  handlers: HookHandler[],
  signal: AbortSignal | undefined,
): RunLimits {
  if (event === "SessionEnd") return { timeouts: sessionEndTimeouts(handlers), signal };
  if (!signal?.aborted || !AFTER_TOOL_EVENTS.has(event)) return { timeouts: undefined, signal };
  const limit = (handler: HookHandler) =>
    Math.min(INTERRUPTED_TIMEOUT_MS, (handler.timeout ?? Infinity) * 1000);
  return {
    timeouts: new Map(handlers.map((handler) => [handler, limit(handler)])),
    signal: undefined,
  };
}

interface ForegroundOutcome {
  exitCode: number;
  stderr: string;
  output: HookOutput | undefined;
}

function asyncInvocationStatus(raw: RawExecution): HookInvocationResult["status"] {
  if (raw.timedOut) return "timeout";
  if (raw.exitCode === 2) return "blocking";
  return "success";
}

function foregroundValidationError(
  handler: HookHandler,
  parsed: ReturnType<typeof parseOutput>,
  decidedOutput: HookOutput | undefined,
): string | undefined {
  if (parsed.validationError !== undefined) return parsed.validationError;
  if (handler.type === "http" && parsed.plainText)
    return "HTTP hook response body must be a JSON object";
  if ((handler.type === "prompt" || handler.type === "agent") && parsed.output && !decidedOutput)
    return "invalid model hook response";
  return undefined;
}

function blocksOnFailure(handler: HookHandler): boolean {
  return (handler.type === "command" || handler.type === "http") && handler.onFailure === "block";
}

function applyFailurePolicy(
  event: HookEventName,
  handler: HookHandler,
  raw: RawExecution,
  validationError: string | undefined,
  output: HookOutput | undefined,
): ForegroundOutcome {
  const failed =
    raw.timedOut === true ||
    (raw.exitCode !== 0 && raw.exitCode !== 2) ||
    validationError !== undefined;
  if (!blocksOnFailure(handler) || !failed || CONTINUATION_EVENTS.has(event))
    return { exitCode: raw.exitCode, stderr: raw.stderr, output };
  const what = raw.timedOut ? "timed out" : "failed";
  const stderr = [`${what}; blocking because onFailure is "block"`, raw.stderr.trim()]
    .filter(Boolean)
    .join("\n");
  return { exitCode: 2, stderr, output: undefined };
}

function foregroundStatus(
  event: HookEventName,
  raw: RawExecution,
  outcome: ForegroundOutcome,
  validationError: string | undefined,
): HookInvocationResult["status"] {
  if (raw.timedOut) return "timeout";
  if (outcome.exitCode === 2 && EXIT_TWO_BLOCKS.has(event)) return "blocking";
  if (validationError || (outcome.exitCode !== 0 && !outcome.output)) return "error";
  return "success";
}

function backgroundSucceeded(event: HookEventName, raw: RawExecution): boolean {
  if (raw.cancelled) return false;
  const { output, validationError } = parseAsyncOutput(raw.stdout);
  const outcome = { exitCode: raw.exitCode, stderr: raw.stderr, output };
  return foregroundStatus(event, raw, outcome, validationError) === "success";
}

function foregroundInvocation(
  input: HookInput,
  source: HookSource,
  handler: HookHandler,
  executed: RawExecution,
): HookInvocationResult {
  if (executed.cancelled) return { source, handler, status: "cancelled" };
  const event = input.hook_event_name;
  const raw = missingHookFile(event, executed) ? { ...executed, exitCode: 1 } : executed;
  const parsed = parseOutput(raw.stdout);
  const decision = modelOutput(event, handler, parsed.output);
  const validationError = foregroundValidationError(handler, parsed, decision.output);
  const outcome = applyFailurePolicy(event, handler, raw, validationError, decision.output);
  const stderr =
    outcome.exitCode === 2 && TOOL_EVENTS.has(event)
      ? `${event}:${scalarText(input.tool_name)} hook error: [${handlerLabel(handler)}]: ${outcome.stderr.trim()}`
      : outcome.stderr;
  return {
    source,
    handler,
    status: foregroundStatus(event, raw, outcome, validationError),
    exitCode: outcome.exitCode,
    output: outcome.output,
    plainText: parsed.plainText,
    stderr,
    error: validationError,
    modelBlock: decision.modelBlock,
  };
}

export class HookEngine {
  readonly #once = new Set<string>();
  readonly #onceRunning = new Set<string>();
  readonly #background = new Set<Promise<void>>();
  #backgroundCancel = new AbortController();
  readonly sources: HookSource[];
  readonly backends: HookBackends;
  readonly #httpUrlAllowlist: string[] | undefined;
  readonly #httpEnvAllowlist: Set<string> | undefined;
  constructor(sources: HookSource[], backends: HookBackends = {}) {
    this.sources = sources;
    this.backends = backends;
    const urlLists = sources.flatMap((source) => source.allowedHttpHookUrls ?? []);
    this.#httpUrlAllowlist = sources.some((source) => source.allowedHttpHookUrls !== undefined)
      ? urlLists
      : undefined;
    const envLists = sources.flatMap((source) => source.httpHookAllowedEnvVars ?? []);
    this.#httpEnvAllowlist = sources.some((source) => source.httpHookAllowedEnvVars !== undefined)
      ? new Set(envLists)
      : undefined;
  }

  #allowedHandler(configuredHandler: HookHandler): HookHandler | undefined {
    if (configuredHandler.type !== "http") return configuredHandler;
    const urlAllowlist = this.#httpUrlAllowlist;
    if (urlAllowlist && !urlAllowlist.some((allowed) => configuredHandler.url.startsWith(allowed)))
      return undefined;
    const envAllowlist = this.#httpEnvAllowlist;
    if (!envAllowlist) return configuredHandler;
    return {
      ...configuredHandler,
      allowedEnvVars: (configuredHandler.allowedEnvVars ?? []).filter((name) =>
        envAllowlist.has(name),
      ),
    };
  }

  #claimJobKey(source: HookSource, handler: HookHandler, seen: Set<string>): string | undefined {
    const key = handlerKey(source, handler);
    const once = source.kind === "skill" && handler.once === true;
    if (seen.has(key) || (once && (this.#once.has(key) || this.#onceRunning.has(key))))
      return undefined;
    seen.add(key);
    if (once) this.#onceRunning.add(key);
    return key;
  }

  #collectGroupJobs(source: HookSource, group: HookGroup, collection: JobCollection): void {
    const { event, input } = collection;
    if (!matches(event, group.matcher, input)) return;
    for (const configuredHandler of group.hooks) {
      const handler = this.#allowedHandler(configuredHandler);
      if (!handler || !supportsHandler(event, handler) || !matchesIf(handler.if, event, input))
        continue;
      const key = this.#claimJobKey(source, handler, collection.seen);
      if (key !== undefined) collection.jobs.push({ source, handler, key });
    }
  }

  #collectJobs(event: HookEventName, input: HookInput): HookJob[] {
    const collection: JobCollection = { event, input, seen: new Set(), jobs: [] };
    for (const source of this.sources) {
      for (const group of source.hooks[event] ?? [])
        this.#collectGroupJobs(source, group, collection);
    }
    return collection.jobs;
  }

  async #deliverAsyncResult(
    input: HookInput,
    source: HookSource,
    handler: CommandHandler,
    raw: RawExecution,
  ): Promise<void> {
    try {
      const parsed = parseAsyncOutput(raw.stdout);
      const invocation: HookInvocationResult = {
        source,
        handler,
        status: asyncInvocationStatus(raw),
        exitCode: raw.exitCode,
        output: parsed.output,
        plainText: parsed.plainText,
        stderr: raw.stderr,
        error: parsed.validationError,
      };
      const merged = mergeResults(input.hook_event_name, [invocation]);
      await this.backends.onAsyncResult?.(
        input,
        merged,
        handler.asyncRewake === true && raw.exitCode === 2,
      );
    } catch (error) {
      console.error("Async hook failed:", error instanceof Error ? error.message : String(error));
    }
  }

  #startBackgroundJob(
    job: HookJob,
    handler: CommandHandler,
    input: HookInput,
    timeout: number | undefined,
    order: CompletionOrder,
  ): HookInvocationResult {
    const { source } = job;
    const pending = this.#runBackgroundJob(job, handler, input, timeout);
    this.#background.add(pending);
    void pending.finally(() => this.#background.delete(pending));
    return {
      source,
      handler,
      status: "background",
      completionOrder: order.next++,
    } satisfies HookInvocationResult;
  }

  async #runBackgroundJob(
    job: HookJob,
    handler: CommandHandler,
    input: HookInput,
    timeout: number | undefined,
  ): Promise<void> {
    const cancel = this.#backgroundCancel.signal;
    let succeeded = false;
    let raw: RawExecution;
    try {
      raw = await executeHandler(handler, input, this.backends, timeout, cancel);
      succeeded = backgroundSucceeded(input.hook_event_name, raw);
    } finally {
      this.#settleOnce(job, succeeded);
    }
    if (!cancel.aborted) await this.#deliverAsyncResult(input, job.source, handler, raw);
  }

  #settleOnce({ source, handler, key }: HookJob, succeeded: boolean): void {
    this.#onceRunning.delete(key);
    if (succeeded && source.kind === "skill" && handler.once === true) this.#once.add(key);
  }

  async #runForegroundJob(
    job: HookJob,
    input: HookInput,
    timeout: number | undefined,
    order: CompletionOrder,
    signal: AbortSignal | undefined,
  ): Promise<HookInvocationResult> {
    const { source, handler } = job;
    let executed: RawExecution;
    try {
      executed = await executeHandler(handler, input, this.backends, timeout, signal);
    } catch (error) {
      this.#settleOnce(job, false);
      throw error;
    }
    const invocation = foregroundInvocation(input, source, handler, executed);
    this.#settleOnce(job, invocation.status === "success");
    return { ...invocation, completionOrder: order.next++ } satisfies HookInvocationResult;
  }

  #runJob(
    job: HookJob,
    input: HookInput,
    limits: RunLimits,
    order: CompletionOrder,
  ): Promise<HookInvocationResult> {
    const handler = job.handler;
    const timeout = limits.timeouts?.get(handler);
    if (handler.type === "command" && (handler.async || handler.asyncRewake))
      return Promise.resolve(this.#startBackgroundJob(job, handler, input, timeout, order));
    return this.#runForegroundJob(job, input, timeout, order, limits.signal);
  }

  async run(input: HookInput, signal?: AbortSignal): Promise<MergedHookResult> {
    const event = input.hook_event_name;
    const jobs = this.#collectJobs(event, input);
    const handlers = jobs.map((job) => job.handler);
    const limits = runLimits(event, handlers, signal);
    const order: CompletionOrder = { next: 0 };
    const invocations = await Promise.all(
      jobs.map((job) => this.#runJob(job, input, limits, order)),
    );
    invocations.sort((left, right) => (left.completionOrder ?? 0) - (right.completionOrder ?? 0));
    const merged = mergeResults(event, invocations);
    return event === "ConfigChange" && input.source === "policy_settings"
      ? { ...merged, blocked: false }
      : merged;
  }

  async waitForBackground(): Promise<void> {
    await Promise.all(this.#background);
  }

  cancelBackground(): void {
    this.#backgroundCancel.abort();
    this.#backgroundCancel = new AbortController();
  }
}

type PermissionDecision = NonNullable<MergedHookResult["permissionDecision"]>;
type ElicitationAction = NonNullable<MergedHookResult["elicitationAction"]>;

const PERMISSION_CANDIDATES = new Map<HookEventName, readonly PermissionDecision[]>([
  ["PreToolUse", ["allow", "ask", "defer", "deny"]],
  ["PreModelSwitch", ["allow", "ask", "deny"]],
]);
const ELICITATION_EVENTS = new Set<HookEventName>(["Elicitation", "ElicitationResult"]);
const ELICITATION_ACTIONS: readonly ElicitationAction[] = ["accept", "decline", "cancel"];

interface MergePolicy {
  readonly event: HookEventName;
  readonly discardsOutput: boolean;
  readonly discardsMessage: boolean;
  readonly discardsContinue: boolean;
}

interface MergeProgress {
  blocked: boolean;
  continueProcessing: boolean;
  permissionDecision: PermissionDecision | undefined;
  permissionRequestDecision: MergedHookResult["permissionRequestDecision"];
  updatedInput: JsonObject | undefined;
  updatedToolOutput: JsonValue | undefined;
  updatedMCPToolOutput: JsonValue | undefined;
  displayContent: string | undefined;
  worktreePath: string | undefined;
  retry: boolean | undefined;
  elicitationAction: ElicitationAction | undefined;
  elicitationContent: JsonObject | undefined;
  initialUserMessage: string | undefined;
  sessionTitle: string | undefined;
  watchPaths: string[] | undefined;
  reloadSkills: boolean | undefined;
  updatedPermissions: JsonValue[] | undefined;
  suppressOriginalPrompt: boolean | undefined;
  exitReason: string | undefined;
  decisionReason: string | undefined;
  stopReason: string | undefined;
  readonly systemMessages: string[];
  readonly terminalSequences: string[];
  readonly additionalContext: string[];
  readonly exitTwoStderr: string[];
}

type SpecificOutputApplier = (progress: MergeProgress, specific: JsonObject) => void;

function initialMergeProgress(): MergeProgress {
  return {
    blocked: false,
    continueProcessing: true,
    permissionDecision: undefined,
    permissionRequestDecision: undefined,
    updatedInput: undefined,
    updatedToolOutput: undefined,
    updatedMCPToolOutput: undefined,
    displayContent: undefined,
    worktreePath: undefined,
    retry: undefined,
    elicitationAction: undefined,
    elicitationContent: undefined,
    initialUserMessage: undefined,
    sessionTitle: undefined,
    watchPaths: undefined,
    reloadSkills: undefined,
    updatedPermissions: undefined,
    suppressOriginalPrompt: undefined,
    exitReason: undefined,
    decisionReason: undefined,
    stopReason: undefined,
    systemMessages: [],
    terminalSequences: [],
    additionalContext: [],
    exitTwoStderr: [],
  };
}

function mergePolicy(event: HookEventName): MergePolicy {
  const discardsOutput = DISCARDS_OUTPUT.has(event);
  const discardsMessage = discardsOutput || DISCARDS_MESSAGE.has(event);
  const discardsContinue = discardsMessage || DISCARDS_CONTINUE.has(event);
  return { event, discardsOutput, discardsMessage, discardsContinue };
}

function jsonObjectOf(value: JsonValue | undefined): JsonObject | undefined {
  if (value === undefined || value === null || Array.isArray(value)) return undefined;
  if (isStringValue(value) || isBooleanValue(value) || isNumber(value)) return undefined;
  return value;
}

function stringListOf(value: JsonValue | undefined): string[] | undefined {
  return Array.isArray(value) && value.every(isStringValue) ? value : undefined;
}

function applyBlockingSignals(
  progress: MergeProgress,
  item: HookInvocationResult,
  event: HookEventName,
): void {
  if (item.exitCode === 2 && item.stderr) progress.exitTwoStderr.push(item.stderr);
  if (item.exitCode === 2 && EXIT_TWO_BLOCKS.has(event)) {
    progress.blocked = true;
    progress.exitReason ??= item.stderr;
  }
  if (!item.modelBlock) return;
  progress.blocked = true;
  const reason = item.output?.reason;
  progress.decisionReason ??= isStringValue(reason) ? reason : undefined;
}

function applyTerminalSequence(
  progress: MergeProgress,
  output: HookOutput | undefined,
  policy: MergePolicy,
): void {
  const sequence = output?.terminalSequence;
  if (!isStringValue(sequence)) return;
  if (validTerminalSequence(sequence)) {
    progress.terminalSequences.push(sequence);
    return;
  }
  if (!policy.discardsMessage) {
    progress.systemMessages.push("Hook returned a disallowed terminal sequence");
  }
}

function applyPlainTextWorktree(
  progress: MergeProgress,
  item: HookInvocationResult,
  event: HookEventName,
): void {
  if (event !== "WorktreeCreate" || item.exitCode !== 0 || !item.plainText) return;
  progress.worktreePath = item.plainText.trim().split(/\r?\n/).filter(Boolean).at(-1);
}

function applyPlainOutput(
  progress: MergeProgress,
  item: HookInvocationResult,
  event: HookEventName,
): void {
  if (item.plainText && PLAIN_CONTEXT.has(event) && item.exitCode === 0) {
    progress.additionalContext.push(item.plainText);
  }
  applyPlainTextWorktree(progress, item, event);
}

function applyCommonOutput(progress: MergeProgress, output: HookOutput, policy: MergePolicy): void {
  const { event } = policy;
  if (output.continue === false && !policy.discardsContinue) {
    progress.continueProcessing = false;
    progress.stopReason ??= isStringValue(output.stopReason) ? output.stopReason : undefined;
  }
  if (isStringValue(output.systemMessage) && !policy.discardsMessage) {
    progress.systemMessages.push(output.systemMessage);
  }
  if (isStringValue(output.additionalContext)) {
    progress.additionalContext.push(output.additionalContext);
  }
  if (event === "PostToolUse" && output.updatedToolOutput !== undefined) {
    progress.updatedToolOutput = output.updatedToolOutput;
  }
  if (output.decision === "block" && DECISION_BLOCKS.has(event)) {
    progress.blocked = true;
    progress.decisionReason ??= output.reason;
  }
}

function eventSpecificOutput(
  item: HookInvocationResult,
  output: HookOutput,
  event: HookEventName,
): JsonObject | undefined {
  if (item.exitCode === 2 && ELICITATION_EVENTS.has(event)) return undefined;
  const specific = output.hookSpecificOutput;
  return specific?.hookEventName === event ? specific : undefined;
}

function applyPermissionDecision(
  progress: MergeProgress,
  specific: JsonObject,
  event: HookEventName,
): void {
  const candidate = PERMISSION_CANDIDATES.get(event)?.find(
    (decision) => decision === specific.permissionDecision,
  );
  if (candidate === undefined) return;
  const current = progress.permissionDecision;
  if (!current || PERMISSION_ORDER[candidate] > PERMISSION_ORDER[current]) {
    progress.permissionDecision = candidate;
    if (isStringValue(specific.permissionDecisionReason)) {
      progress.decisionReason = specific.permissionDecisionReason;
    }
  }
  if (event !== "PreToolUse" || (candidate !== "allow" && candidate !== "ask")) return;
  const updatedInput = jsonObjectOf(specific.updatedInput);
  if (updatedInput) progress.updatedInput = updatedInput;
}

function applyToolOutputOverrides(progress: MergeProgress, specific: JsonObject): void {
  if (specific.updatedToolOutput !== undefined) {
    progress.updatedToolOutput = specific.updatedToolOutput;
  }
  if (specific.updatedMCPToolOutput !== undefined) {
    progress.updatedMCPToolOutput = specific.updatedMCPToolOutput;
  }
}

function applyMessageDisplay(progress: MergeProgress, specific: JsonObject): void {
  if (isStringValue(specific.displayContent)) progress.displayContent = specific.displayContent;
}

function applyWorktreePath(progress: MergeProgress, specific: JsonObject): void {
  if (isStringValue(specific.worktreePath)) progress.worktreePath = specific.worktreePath;
}

function applyPermissionRequest(progress: MergeProgress, specific: JsonObject): void {
  const decision = jsonObjectOf(specific.decision);
  if (decision === undefined) return;
  if (decision.behavior === "deny") {
    progress.permissionRequestDecision = "deny";
    progress.blocked = true;
    if (isStringValue(decision.message)) progress.decisionReason = decision.message;
  }
  if (decision.behavior === "allow") progress.permissionRequestDecision = "allow";
  if (decision.behavior === "allow" && Array.isArray(decision.updatedPermissions)) {
    progress.updatedPermissions = decision.updatedPermissions;
  }
  const updatedInput = jsonObjectOf(decision.updatedInput);
  if (updatedInput) progress.updatedInput = updatedInput;
}

function applyPermissionDenied(progress: MergeProgress, specific: JsonObject): void {
  if (specific.retry === true) progress.retry = true;
}

function applyElicitation(progress: MergeProgress, specific: JsonObject): void {
  const action = ELICITATION_ACTIONS.find((candidate) => candidate === specific.action);
  if (action === undefined) return;
  progress.elicitationAction = action;
  const content = jsonObjectOf(specific.content);
  if (content) progress.elicitationContent = content;
}

function applyWatchPaths(progress: MergeProgress, specific: JsonObject): void {
  const watchPaths = stringListOf(specific.watchPaths);
  if (watchPaths) progress.watchPaths = watchPaths;
}

function applySessionStart(progress: MergeProgress, specific: JsonObject): void {
  if (isStringValue(specific.initialUserMessage)) {
    progress.initialUserMessage = specific.initialUserMessage;
  }
  if (isStringValue(specific.sessionTitle)) progress.sessionTitle = specific.sessionTitle;
  applyWatchPaths(progress, specific);
  if (specific.reloadSkills === true) progress.reloadSkills = true;
}

function applyUserPromptSubmit(progress: MergeProgress, specific: JsonObject): void {
  if (isStringValue(specific.sessionTitle)) progress.sessionTitle = specific.sessionTitle;
  if (specific.suppressOriginalPrompt === true) progress.suppressOriginalPrompt = true;
}

const SPECIFIC_OUTPUT_APPLIERS = new Map<HookEventName, SpecificOutputApplier>([
  ["PostToolUse", applyToolOutputOverrides],
  ["MessageDisplay", applyMessageDisplay],
  ["WorktreeCreate", applyWorktreePath],
  ["PermissionRequest", applyPermissionRequest],
  ["PermissionDenied", applyPermissionDenied],
  ["Elicitation", applyElicitation],
  ["ElicitationResult", applyElicitation],
  ["SessionStart", applySessionStart],
  ["UserPromptSubmit", applyUserPromptSubmit],
  ["CwdChanged", applyWatchPaths],
  ["FileChanged", applyWatchPaths],
]);

function applySpecificOutput(
  progress: MergeProgress,
  specific: JsonObject,
  event: HookEventName,
): void {
  if (isStringValue(specific.additionalContext)) {
    progress.additionalContext.push(specific.additionalContext);
  }
  applyPermissionDecision(progress, specific, event);
  SPECIFIC_OUTPUT_APPLIERS.get(event)?.(progress, specific);
}

function mergeInvocation(
  progress: MergeProgress,
  item: HookInvocationResult,
  policy: MergePolicy,
): void {
  const { event } = policy;
  const output = item.output;
  applyBlockingSignals(progress, item, event);
  applyTerminalSequence(progress, output, policy);
  if (policy.discardsOutput) return;
  if (!output) {
    applyPlainOutput(progress, item, event);
    return;
  }
  applyCommonOutput(progress, output, policy);
  const specific = eventSpecificOutput(item, output, event);
  if (!specific) {
    applyPlainTextWorktree(progress, item, event);
    return;
  }
  if (event === "WorktreeCreate" && item.exitCode !== 0) return;
  applySpecificOutput(progress, specific, event);
}

function mergedReason(progress: MergeProgress): string | undefined {
  if (progress.continueProcessing) {
    return progress.decisionReason ?? progress.exitReason ?? progress.stopReason;
  }
  return progress.stopReason ?? progress.decisionReason ?? progress.exitReason;
}

export function mergeResults(
  event: HookEventName,
  invocations: HookInvocationResult[],
): MergedHookResult {
  const policy = mergePolicy(event);
  const progress = initialMergeProgress();
  for (const item of invocations) mergeInvocation(progress, item, policy);
  if (progress.permissionDecision === "deny") progress.blocked = true;
  return {
    invocations,
    blocked: progress.blocked,
    continue: progress.continueProcessing,
    reason: mergedReason(progress),
    systemMessages: progress.systemMessages,
    terminalSequences: progress.terminalSequences,
    additionalContext: progress.additionalContext,
    exitTwoStderr: progress.exitTwoStderr,
    permissionDecision: progress.permissionDecision,
    permissionRequestDecision: progress.permissionRequestDecision,
    updatedInput: progress.updatedInput,
    updatedToolOutput: progress.updatedToolOutput,
    updatedMCPToolOutput: progress.updatedMCPToolOutput,
    displayContent: progress.displayContent,
    worktreePath: progress.worktreePath,
    retry: progress.retry,
    elicitationAction: progress.elicitationAction,
    elicitationContent: progress.elicitationContent,
    initialUserMessage: progress.initialUserMessage,
    sessionTitle: progress.sessionTitle,
    suppressOriginalPrompt: progress.suppressOriginalPrompt,
    watchPaths: progress.watchPaths,
    reloadSkills: progress.reloadSkills,
    updatedPermissions: progress.updatedPermissions,
  };
}
