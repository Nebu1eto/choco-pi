import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { compile, obj, oneOf, str, unknown } from "@earendil-works/pi-schema";
import { isRuntimeMap, isString, type RuntimeValue } from "@choco-pi/shared/runtime-values";
import { readGlobalSlot, writeGlobalSlot } from "@choco-pi/shared/symbols";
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
  projectTrust: "trusted" | "untrusted" | "undecided";
  worktrees: Set<string>;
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

const matchesRootSession = compile(
  obj(
    {
      transcriptPath: str(),
      projectDir: str(),
      envFile: str(),
      projectTrust: oneOf(["trusted", "untrusted", "undecided"]),
      worktrees: unknown(),
      backgroundTasks: unknown(),
    },
    { open: true },
  ),
).check;

function isRootSession(value: RuntimeValue): value is RootSession {
  return (
    matchesRootSession(value) &&
    value.worktrees instanceof Set &&
    value.backgroundTasks instanceof Function
  );
}

function isSessionRootMap(value: RuntimeValue): value is Map<string, string> {
  if (!isRuntimeMap(value)) return false;
  for (const [sessionId, rootSessionId] of value) {
    if (!isString(sessionId) || !isString(rootSessionId)) return false;
  }
  return true;
}

function isRootSessionMap(value: RuntimeValue): value is Map<string, RootSession> {
  if (!isRuntimeMap(value)) return false;
  for (const [sessionId, session] of value) {
    if (!isString(sessionId) || !isRootSession(session)) return false;
  }
  return true;
}

function subagentSessionRoots(): Map<string, string> {
  const existing = readGlobalSlot(SESSION_ROOTS_KEY);
  if (existing === undefined) {
    const roots = new Map<string, string>();
    writeGlobalSlot(SESSION_ROOTS_KEY, roots);
    return roots;
  }
  if (!isSessionRootMap(existing)) {
    throw new TypeError("Subagent session root slot must be a Map<string, string>.");
  }
  return existing;
}

function rootSessions(): Map<string, RootSession> {
  const existing = readGlobalSlot(ROOT_SESSIONS_KEY);
  if (existing === undefined) {
    const sessions = new Map<string, RootSession>();
    writeGlobalSlot(ROOT_SESSIONS_KEY, sessions);
    return sessions;
  }
  if (!isRootSessionMap(existing)) {
    throw new TypeError("Root session slot must be a Map<string, RootSession>.");
  }
  return existing;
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

export function isSubagentSession(sessionId: string): boolean {
  const registry: unknown = Object.getOwnPropertyDescriptor(
    globalThis,
    SUBAGENTS_MANAGER_KEY,
  )?.value;
  return isChildSessionRegistry(registry) && registry.isChildSessionId(sessionId) === true;
}

export function resolveSubagentIdentity(
  sessionId: string,
  ctx: ExtensionContext,
): SubagentIdentity | undefined {
  if (!isSubagentSession(sessionId)) return undefined;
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

export function isOnlyRootSession(sessionId: string): boolean {
  return [...rootSessions().keys()].every((other) => other === sessionId);
}
