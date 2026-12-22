import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { compile, lit, obj, unknown } from "@earendil-works/pi-schema";
import type {
  CompactionEntry,
  CustomToolCallEvent,
  ExtensionContext,
  SessionBeforeCompactEvent,
  ToolResultEvent,
  ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";
import type { SubagentIdentity } from "./session-identity.ts";
import type {
  HookEventName,
  HookInput,
  HookSource,
  JsonObject,
  MergedHookResult,
} from "./types.ts";
import type { HookDispatch } from "./supplemental-events.ts";
import { isStringValue } from "./validation.ts";
import { toJsonObject, toJsonValue } from "./json-boundary.ts";
import { isFunction, isString, type RuntimeValue } from "@choco-pi/shared/runtime-values";

const TOOL_NAMES = new Map([
  ["bash", "Bash"],
  ["read", "Read"],
  ["edit", "Edit"],
  ["write", "Write"],
  ["grep", "Grep"],
  ["find", "Glob"],
  ["ls", "Glob"],
]);

export function claudeToolName(name: string): string {
  return TOOL_NAMES.get(name) ?? name;
}
export function sourceForStart(reason: string): string {
  if (reason === "fork") return "fork";
  if (reason === "resume") return "resume";
  if (reason === "new") return "clear";
  return "startup";
}
export function endReason(reason: string, mode: string): string {
  if (reason === "resume") return "resume";
  if (reason === "new") return "clear";
  if (reason === "quit" && mode === "tui") return "prompt_input_exit";
  return "other";
}
export const USER_STDERR_EVENTS = new Set<HookEventName>([
  "SessionStart",
  "SessionEnd",
  "CwdChanged",
  "FileChanged",
  "PostCompact",
  "PostModelSwitch",
]);
export const PROMPT_CACHE_TTL_SECONDS = 300;

export function textContent(
  content: string | ReadonlyArray<{ type: string; text?: string }>,
): string {
  if (isStringValue(content)) return content;
  return content.flatMap((item) => (isStringValue(item.text) ? [item.text] : [])).join("\n");
}

export function resumeCost(ctx: ExtensionContext): JsonObject {
  const entries = ctx.sessionManager.getEntries();
  const lastIndex = entries.findLastIndex(
    (entry) => entry.type === "message" && entry.message.role === "assistant",
  );
  const last = entries[lastIndex];
  if (last?.type !== "message" || last.message.role !== "assistant") return {};
  const usage = last.message.usage;
  const seconds = Math.max(0, Math.round((Date.now() - last.message.timestamp) / 1000));
  const contextTokens = usage.input + usage.cacheRead + usage.cacheWrite + usage.output;
  const compactedSince = entries.slice(lastIndex + 1).some((entry) => entry.type === "compaction");
  const cacheWritePerMillion = ctx.model?.cost.cacheWrite ?? 0;
  return {
    seconds_since_last_response: seconds,
    context_tokens: contextTokens,
    prompt_cache_likely_expired: seconds > PROMPT_CACHE_TTL_SECONDS || compactedSince,
    estimated_cache_write_usd: (contextTokens * cacheWritePerMillion) / 1_000_000,
  };
}
export function textOf(message: AgentMessage | undefined): string {
  if (message?.role !== "assistant") return "";
  return message.content.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("");
}

export function stopFailureType(message: string): string {
  if (/rate.?limit/i.test(message)) return "rate_limit";
  if (/overload|service unavailable/i.test(message)) return "overloaded";
  if (/auth|unauthorized|forbidden/i.test(message)) return "authentication_failed";
  if (/billing|payment/i.test(message)) return "billing_error";
  if (/model.+not found/i.test(message)) return "model_not_found";
  if (/max(?:imum)? output|output tokens/i.test(message)) return "max_output_tokens";
  if (/invalid request/i.test(message)) return "invalid_request";
  if (/server error/i.test(message)) return "server_error";
  return "unknown";
}

interface WorktreeRemovalRequest {
  readonly path: string;
  claim(): void;
  done(): void;
}

export function isWorktreeRemovalRequest(payload: RuntimeValue): payload is WorktreeRemovalRequest {
  if (!(payload instanceof Object) || Array.isArray(payload)) return false;
  return (
    "path" in payload &&
    isString(payload.path) &&
    "claim" in payload &&
    isFunction(payload.claim) &&
    "done" in payload &&
    isFunction(payload.done)
  );
}

const BACKGROUND_ADOPTION_SIGNAL = Symbol.for("choco-pi:compaction-background-adoption");

type ToolResultContent = ToolResultEvent["content"];

export function toolResultHookInput(
  event: ToolResultEvent,
  toolName: string,
  started: number | undefined,
): JsonObject {
  const extra: JsonObject = {
    tool_name: toolName,
    tool_input: toJsonObject(event.input),
    tool_use_id: event.toolCallId,
  };
  if (started !== undefined) extra.duration_ms = Date.now() - started;
  if (event.isError) {
    extra.error = event.content
      .flatMap((item) => (item.type === "text" ? [item.text] : []))
      .join("\n");
    return extra;
  }
  extra.tool_response = {
    content: toJsonValue(event.content),
    details: toJsonValue(event.details),
  };
  return extra;
}

export function hookFeedback(result: MergedHookResult): string[] {
  const blockReason = result.blocked && result.reason && result.continue ? [result.reason] : [];
  return [...blockReason, ...result.exitTwoStderr];
}

export function updatedToolOutputText(
  result: MergedHookResult,
  toolName: string,
): string | undefined {
  const mcpOutput = toolName.startsWith("mcp__") ? result.updatedMCPToolOutput : undefined;
  const updatedOutput = result.updatedToolOutput ?? mcpOutput;
  if (updatedOutput === undefined) return undefined;
  return isStringValue(updatedOutput) ? updatedOutput : JSON.stringify(updatedOutput);
}

export function textPart(text: string): ToolResultContent[number] {
  return { type: "text", text };
}

export function toolResultReplacement(
  content: ToolResultContent,
  appended: ToolResultContent,
  updatedText: string | undefined,
): ToolResultEventResult | undefined {
  if (updatedText !== undefined) return { content: [textPart(updatedText), ...appended] };
  if (appended.length) return { content: [...content, ...appended] };
  return undefined;
}
const matchesAdoptionSignal = compile(
  obj({ version: lit(1), willAdopt: unknown(), isAdoption: unknown() }, { open: true }),
).check;
interface AdoptionSignal {
  willAdopt(sessionId: string, event: SessionBeforeCompactEvent): Promise<RuntimeValue>;
  isAdoption(sessionId: string, entry: CompactionEntry): RuntimeValue;
}
function isAdoptionSignal<T>(value: T): value is T & AdoptionSignal {
  return (
    matchesAdoptionSignal(value) &&
    value.willAdopt instanceof Function &&
    value.isAdoption instanceof Function
  );
}
export function isCallback(value: RuntimeValue): value is () => void {
  return value instanceof Function;
}
export interface AwaitedEventBus {
  on(channel: string, handler: (payload: RuntimeValue) => Promise<void>): () => void;
}
function adoptionSignal(): AdoptionSignal | undefined {
  const found: unknown = Object.getOwnPropertyDescriptor(
    globalThis,
    BACKGROUND_ADOPTION_SIGNAL,
  )?.value;
  return isAdoptionSignal(found) ? found : undefined;
}
export async function isBackgroundAdoptionRequest(
  ctx: ExtensionContext,
  event: SessionBeforeCompactEvent,
): Promise<boolean> {
  const signal = adoptionSignal();
  if (!signal) return false;
  const sessionId = ctx.sessionManager.getSessionId();
  try {
    return (await signal.willAdopt(sessionId, event)) === true;
  } catch {
    return false;
  }
}
export function isBackgroundAdoptionEntry(ctx: ExtensionContext, entry: CompactionEntry): boolean {
  const signal = adoptionSignal();
  if (!signal) return false;
  return signal.isAdoption(ctx.sessionManager.getSessionId(), entry) === true;
}

export function configuredHookRows(sources: HookSource[]): string[] {
  return sources.flatMap(sourceHookRows);
}
function sourceHookRows(source: HookSource): string[] {
  return Object.entries(source.hooks).flatMap(([event, groups]) =>
    (groups ?? []).flatMap((group) =>
      group.hooks.map(
        (handler) =>
          `${event} ${group.matcher ?? "*"} [${handler.type}] (${source.kind}: ${source.id})`,
      ),
    ),
  );
}
export function warnBlockedReason(ctx: ExtensionContext, reason: string | undefined): void {
  if (reason && ctx.hasUI) ctx.ui.notify(reason, "warning");
}
export type HookWorktree =
  | { kind: "none" }
  | { kind: "created"; path: string }
  | { kind: "blocked"; reason: string };

export async function createHookWorktree(
  dispatch: HookDispatch,
  ctx: ExtensionContext,
  call: Pick<CustomToolCallEvent, "input" | "toolCallId">,
): Promise<HookWorktree> {
  const { input, toolCallId } = call;
  if (input.isolation !== "worktree") return { kind: "none" };
  const created = await dispatch("WorktreeCreate", ctx, {
    name:
      Object.prototype.toString.call(input.name) === "[object String]"
        ? String(input.name)
        : `agent-${toolCallId.slice(0, 8)}`,
  });
  if (created.invocations.length === 0) return { kind: "none" };
  if (created.blocked || !created.worktreePath)
    return { kind: "blocked", reason: created.reason ?? "WorktreeCreate hook returned no path" };
  return { kind: "created", path: created.worktreePath };
}

export function hookEffort(
  thinkingLevel: ExtensionContext["thinkingLevel"],
): HookInput["effort"] | undefined {
  if (thinkingLevel === "minimal") return { level: "low" };
  if (thinkingLevel && thinkingLevel !== "off") return { level: thinkingLevel };
  return undefined;
}

export function subagentInputFields(identity: SubagentIdentity | undefined): JsonObject {
  if (!identity) return {};
  return {
    agent_id: identity.agentId,
    agent_type: identity.agentType,
    root_session_id: identity.rootSessionId,
  };
}

export interface ModelSwitchUsage {
  contextTokens: number;
  idleSeconds: number;
}

export function modelSwitchUsage(ctx: ExtensionContext): ModelSwitchUsage {
  const last = ctx.sessionManager
    .getEntries()
    .findLast((entry) => entry.type === "message" && entry.message.role === "assistant");
  const usage =
    last?.type === "message" && last.message.role === "assistant" ? last.message.usage : undefined;
  const contextTokens = usage ? usage.input + usage.cacheRead + usage.cacheWrite + usage.output : 0;
  const idleSeconds =
    last?.type === "message" ? (Date.now() - last.message.timestamp) / 1000 : Infinity;
  return { contextTokens, idleSeconds };
}

export function stopHookBlockCap(): number {
  const configuredCap = Number(process.env.CLAUDE_CODE_STOP_HOOK_BLOCK_CAP ?? 8);
  return Number.isSafeInteger(configuredCap) && configuredCap > 0 ? configuredCap : 8;
}

export function sessionEndHandlers(sources: HookSource[]) {
  return sources.flatMap((source) =>
    (source.hooks.SessionEnd ?? []).flatMap((group) => group.hooks),
  );
}

export interface RepoRootRequest {
  directory: string;
  complete(): void;
}

export function repoRootRequest(payload: RuntimeValue): RepoRootRequest | undefined {
  if (!(payload instanceof Object) || Array.isArray(payload)) return undefined;
  const directory = "directory" in payload ? payload.directory : undefined;
  if (Object.prototype.toString.call(directory) !== "[object String]") return undefined;
  let completed = false;
  return {
    directory: String(directory),
    complete: () => {
      if (completed) return;
      completed = true;
      if ("done" in payload && isCallback(payload.done)) payload.done();
    },
  };
}

export function refreshesHookEnvironment(event: HookEventName): boolean {
  return event === "SessionStart" || event === "CwdChanged" || event === "FileChanged";
}

export function hooksMessage(lines: string[]) {
  return { customType: "choco-pi-hooks", content: lines.join("\n"), display: false };
}

export function haltsProcessing(result: MergedHookResult): boolean {
  return result.blocked || !result.continue;
}
