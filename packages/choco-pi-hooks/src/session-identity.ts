import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { compile, obj, unknown } from "@earendil-works/pi-schema";
import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import type { JsonObject } from "./types.ts";
import { isStringValue, parseRuntimeRecord } from "./validation.ts";

const SUBAGENTS_MANAGER_KEY = Symbol.for("pi-subagents:manager");
const SUBAGENT_SESSION_MARKER = "choco-pi:subagent";
const SESSION_ROOTS_KEY = Symbol.for("choco-pi-hooks:subagent-session-roots");
const ROOT_SESSIONS_KEY = Symbol.for("choco-pi-hooks:root-sessions");

export interface SubagentIdentity {
  rootSessionId: string;
  agentId?: string;
  agentType?: string;
}

export interface RootSession {
  transcriptPath: string;
  projectDir: string;
  envFile: string;
  backgroundTasks(): JsonObject[];
}

interface ChildSessionRegistry {
  isChildSessionId(sessionId: string): RuntimeValue;
}

const matchesChildSessionRegistry = compile(
  obj({ isChildSessionId: unknown() }, { open: true }),
).check;

function isChildSessionRegistry<T>(value: T): value is T & ChildSessionRegistry {
  return matchesChildSessionRegistry(value) && value.isChildSessionId instanceof Function;
}

function subagentSessionRoots(): Map<string, string> {
  // SAFETY: Symbol.for provides a process-wide slot that only this module writes, always with a Map.
  const slot = globalThis as typeof globalThis & { [SESSION_ROOTS_KEY]?: Map<string, string> };
  slot[SESSION_ROOTS_KEY] ??= new Map();
  return slot[SESSION_ROOTS_KEY];
}

function rootSessions(): Map<string, RootSession> {
  // SAFETY: Symbol.for provides a process-wide slot that only this module writes, always with a Map.
  const slot = globalThis as typeof globalThis & { [ROOT_SESSIONS_KEY]?: Map<string, RootSession> };
  slot[ROOT_SESSIONS_KEY] ??= new Map();
  return slot[ROOT_SESSIONS_KEY];
}

function nonEmptyText(value: RuntimeValue): string | undefined {
  return isStringValue(value) && value ? value : undefined;
}

function subagentMarker(ctx: ExtensionContext) {
  const marker = ctx.sessionManager
    .getEntries()
    .findLast((entry) => entry.type === "custom" && entry.customType === SUBAGENT_SESSION_MARKER);
  return parseRuntimeRecord(marker?.type === "custom" ? marker.data : undefined);
}

export function resolveSubagentIdentity(
  sessionId: string,
  ctx: ExtensionContext,
): SubagentIdentity | undefined {
  const registry: unknown = Object.getOwnPropertyDescriptor(
    globalThis,
    SUBAGENTS_MANAGER_KEY,
  )?.value;
  if (!isChildSessionRegistry(registry)) return undefined;
  if (registry.isChildSessionId(sessionId) !== true) return undefined;
  const record = subagentMarker(ctx);
  const parent = nonEmptyText(record?.parentSessionId);
  if (!parent) return undefined;
  return {
    rootSessionId: subagentSessionRoots().get(parent) ?? parent,
    agentId: nonEmptyText(record?.agentId),
    agentType: nonEmptyText(record?.agentType),
  };
}

export function registerSubagentSession(sessionId: string, identity: SubagentIdentity): void {
  subagentSessionRoots().set(sessionId, identity.rootSessionId);
}

export function unregisterSubagentSession(sessionId: string): void {
  subagentSessionRoots().delete(sessionId);
}

export function registerRootSession(sessionId: string, session: RootSession): () => void {
  const sessions = rootSessions();
  sessions.set(sessionId, session);
  return () => {
    if (sessions.get(sessionId) === session) sessions.delete(sessionId);
  };
}

export function rootSession(sessionId: string): RootSession | undefined {
  return rootSessions().get(sessionId);
}
