import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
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

export function hasOtherActiveScope(scope: SessionScope): boolean {
  for (const candidate of scopes.values()) {
    if (candidate !== scope && candidate.active) return true;
  }
  return false;
}
