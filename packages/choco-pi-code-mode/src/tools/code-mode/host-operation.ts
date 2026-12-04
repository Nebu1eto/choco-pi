import { errorMessage } from "@choco-pi/shared/value-guards";
import type { BoundaryValue } from "../boundary.ts";
import type { CodeModeHostSession } from "./host-session.ts";

export function cancelOperation(session: CodeModeHostSession, id: number): Error {
  const error = abortError();
  try {
    session.send({ type: "operation/cancel", id });
  } catch {}
  session.rejectOperation(id, error);
  return error;
}

export function operationAbort(session: CodeModeHostSession, id: number): () => void {
  return () => {
    cancelOperation(session, id);
  };
}

export function abortError(): Error {
  const error = new Error("Code-mode operation aborted");
  error.name = "AbortError";
  return error;
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

export function toError(error: BoundaryValue): Error {
  return error instanceof Error ? error : new Error(errorMessage(error));
}
