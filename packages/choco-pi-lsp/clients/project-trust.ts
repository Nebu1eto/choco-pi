import { AsyncLocalStorage } from "node:async_hooks";
import {
  isBoolean,
  isFunction,
  readObjectProperty,
  type LspBoundaryValue,
} from "./runtime-guards.ts";
import { BoundedLruCache } from "./bounded-cache.ts";
import { logExtension } from "./extension-log.ts";
import { recordDegradation } from "./degradation-ledger.ts";

export type ProjectTrustState = "trusted" | "untrusted" | "unknown";

export interface ProjectTrustGrant {
  readonly sessionId: string | undefined;
  readonly state: ProjectTrustState;
  readonly projectDir: string;
}

interface SessionTrust {
  state: ProjectTrustState;
}

interface TrustScope {
  readonly state: ProjectTrustState;
  readonly projectDir: string;
  readonly session: SessionTrust;
}

const SESSION_TRUST_CAPACITY = 256;
const REFUSAL_WARNING_CAP = 200;

const trustScope = new AsyncLocalStorage<TrustScope>();
const sessionTrusts = new BoundedLruCache<string, SessionTrust>(SESSION_TRUST_CAPACITY);
const refusalWarnings = new Set<string>();
let unscopedState: ProjectTrustState = "unknown";
let trustGeneration = 0;

export function getProjectTrustGeneration(): number {
  return trustGeneration;
}

function noteTransition(previous: ProjectTrustState, next: ProjectTrustState): void {
  refusalWarnings.clear();
  trustGeneration += 1;
  logExtension({
    subsystem: "project-trust",
    level: "debug",
    message: `project trust state transitioned: ${previous} -> ${next}`,
    metadata: { previous, next },
  });
}

export function readProjectTrustFromContext(ctx: LspBoundaryValue): ProjectTrustState {
  try {
    const accessor = readObjectProperty(ctx, "isProjectTrusted");
    if (!isFunction(accessor)) return "unknown";

    const trusted = accessor.call(ctx);

    if (!isBoolean(trusted)) return "unknown";
    return trusted ? "trusted" : "untrusted";
  } catch (accessorErr) {
    logExtension({
      subsystem: "project-trust",
      level: "warn",
      message: "isProjectTrusted() threw -- treating the project as untrusted",
      metadata: { error: String(accessorErr) },
    });
    return "untrusted";
  }
}

function updateSessionTrust(grant: ProjectTrustGrant): SessionTrust {
  const key = grant.sessionId ?? "";
  const known = sessionTrusts.get(key);
  if (!known) {
    const created: SessionTrust = { state: grant.state };
    sessionTrusts.set(key, created);
    return created;
  }
  if (known.state !== grant.state) {
    const previous = known.state;
    known.state = grant.state;
    noteTransition(previous, grant.state);
  }
  return known;
}

export function runWithProjectTrust<T>(grant: ProjectTrustGrant, fn: () => T): T {
  const session = updateSessionTrust(grant);

  return trustScope.run({ state: grant.state, projectDir: grant.projectDir, session }, fn);
}

export function endSessionTrust(sessionId: string | undefined): void {
  const key = sessionId ?? "";
  const ended = sessionTrusts.get(key);

  if (ended) ended.state = "unknown";
  sessionTrusts.delete(key);
}

export function sessionTrustState(sessionId: string | undefined): ProjectTrustState {
  return sessionTrusts.get(sessionId ?? "")?.state ?? "unknown";
}

export function setProjectTrustState(next: ProjectTrustState): void {
  if (next === unscopedState) return;
  const previous = unscopedState;
  unscopedState = next;
  noteTransition(previous, next);
}

export function getProjectTrustState(): ProjectTrustState {
  const scope = trustScope.getStore();
  if (!scope) return unscopedState;
  return scope.state === "trusted" ? scope.session.state : scope.state;
}

export function currentProjectDir(): string {
  return trustScope.getStore()?.projectDir ?? process.cwd();
}

export function isProjectExecutionAllowed(): boolean {
  return getProjectTrustState() === "trusted";
}

export function noteTrustRefusal(context: string): void {
  recordDegradation({
    kind: "trust-refusal",
    subject: context,
    reason: projectTrustDenialReason() ?? "project trust denied",
  });
  if (refusalWarnings.has(context)) return;
  if (refusalWarnings.size >= REFUSAL_WARNING_CAP) refusalWarnings.clear();
  refusalWarnings.add(context);
  logExtension({
    subsystem: "project-trust",
    level: "warn",
    message: `execution blocked: ${context}`,
    metadata: { context, trustState: getProjectTrustState() },
  });
}

export function assertInstallAllowed(context: string): boolean {
  if (isProjectExecutionAllowed()) return true;
  noteTrustRefusal(context);
  return false;
}

export function projectTrustDenialReason(): string | undefined {
  const state = getProjectTrustState();
  if (state === "trusted") return undefined;
  return state === "untrusted"
    ? "project is not trusted (host isProjectTrusted() === false)"
    : "project trust could not be read, so the project counts as not trusted";
}
