import type { AgentToolResult, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { runWithActivitySession } from "./activity.ts";
import { createCloneStore, type CloneStore } from "./github-extract.ts";
import { createResultStore, type ResultStore } from "./storage.ts";

const MAX_ENDED_SCOPES = 32;

export interface SessionScope {
  readonly sessionId: string;
  readonly results: ResultStore;
  readonly clones: CloneStore;
  readonly pendingFetches: Map<string, AbortController>;
  active: boolean;
  widgetVisible: boolean;
  widgetUnsubscribe: (() => void) | null;
}

const scopes = new Map<string, SessionScope>();

export function sessionScope(ctx: Pick<ExtensionContext, "sessionManager">): SessionScope {
  const sessionId = ctx.sessionManager.getSessionId();
  const existing = scopes.get(sessionId);
  if (existing) return existing;
  const scope: SessionScope = {
    sessionId,
    results: createResultStore(),
    clones: createCloneStore(sessionId),
    pendingFetches: new Map(),
    active: false,
    widgetVisible: false,
    widgetUnsubscribe: null,
  };
  scopes.set(sessionId, scope);
  return scope;
}

export function endSessionScope(scope: SessionScope): void {
  scope.active = false;
  scopes.delete(scope.sessionId);
  scopes.set(scope.sessionId, scope);
  const ended = [...scopes.values()].filter((candidate) => !candidate.active);
  for (const expired of ended.slice(0, -MAX_ENDED_SCOPES)) scopes.delete(expired.sessionId);
}

class SessionChangedError extends Error {
  constructor() {
    super("The session changed before this call finished; its result was not stored.");
    this.name = "SessionChangedError";
  }
}

export interface SessionRun {
  readonly scope: SessionScope;
  isCurrent(): boolean;
  assertCurrent(): void;
}

export function beginSessionRun(scope: SessionScope): SessionRun {
  const { epoch } = scope.results;
  const isCurrent = () => scope.results.epoch === epoch;
  return {
    scope,
    isCurrent,
    assertCurrent() {
      if (!isCurrent()) throw new SessionChangedError();
    },
  };
}

export async function runSessionTool<Result>(
  ctx: Pick<ExtensionContext, "sessionManager">,
  run: (session: SessionRun) => Promise<Result>,
): Promise<Result | AgentToolResult<{ error: string }>> {
  const scope = sessionScope(ctx);
  const session = beginSessionRun(scope);
  try {
    return await runWithActivitySession(scope.sessionId, () => run(session));
  } catch (cause) {
    if (!(cause instanceof SessionChangedError)) throw cause;
    return {
      content: [{ type: "text", text: `Error: ${cause.message}` }],
      details: { error: cause.message },
    };
  }
}
