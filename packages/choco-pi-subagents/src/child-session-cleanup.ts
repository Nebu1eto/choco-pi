import type { RuntimeValue } from "@choco-pi/shared/runtime-values";

export const SHELL_MANAGER_SYMBOL: unique symbol = Symbol.for("choco-pi-shells:manager");
export const CODEX_TRANSPORT_CLEANUP_SYMBOL: unique symbol = Symbol.for(
  "choco-pi-codex:transport-cleanup",
);

export interface ChildSessionOwner {
  sessionManager: { getSessionId(): string };
}

type CleanupOwner = (this: RuntimeValue, ownerId: string) => RuntimeValue;

interface ResolvedCleanup {
  candidate: object;
  cleanupOwner: CleanupOwner;
}

function isSlotObject(value: RuntimeValue): value is object {
  return Object(value) === value;
}

function isCleanupOwner(value: RuntimeValue): value is CleanupOwner {
  return value instanceof Function;
}

function resolveCleanup(
  symbol: typeof SHELL_MANAGER_SYMBOL | typeof CODEX_TRANSPORT_CLEANUP_SYMBOL,
): ResolvedCleanup | undefined {
  try {
    const candidate: unknown = Object.getOwnPropertyDescriptor(globalThis, symbol)?.value;
    if (!isSlotObject(candidate) || !("cleanupOwner" in candidate)) return undefined;
    const cleanupOwner = candidate.cleanupOwner;
    if (!isCleanupOwner(cleanupOwner)) return undefined;
    return { candidate, cleanupOwner };
  } catch {
    return undefined;
  }
}

function startCleanup(cleanup: ResolvedCleanup, ownerId: string): void {
  try {
    const result = cleanup.cleanupOwner.call(cleanup.candidate, ownerId);
    void Promise.resolve(result).catch(() => {});
  } catch {}
}

export function cleanupChildSessionOwner(session: ChildSessionOwner): void {
  const cleanups = [
    resolveCleanup(SHELL_MANAGER_SYMBOL),
    resolveCleanup(CODEX_TRANSPORT_CLEANUP_SYMBOL),
  ].filter((cleanup): cleanup is ResolvedCleanup => cleanup !== undefined);
  if (cleanups.length === 0) return;

  let ownerId: string;
  try {
    ownerId = session.sessionManager.getSessionId();
  } catch {
    return;
  }

  for (const cleanup of cleanups) startCleanup(cleanup, ownerId);
}

interface ShutdownCapableSession {
  extensionRunner?: {
    hasHandlers(event: "session_shutdown"): boolean;
    emit(event: { type: "session_shutdown"; reason: "quit" }): Promise<void | object>;
  };
}

export function emitChildSessionShutdown(
  session: ShutdownCapableSession,
): Promise<void> | undefined {
  const runner = session.extensionRunner;
  if (!runner?.hasHandlers("session_shutdown")) return undefined;
  return runner.emit({ type: "session_shutdown", reason: "quit" }).then(
    () => undefined,
    () => undefined,
  );
}
