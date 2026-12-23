import { errorMessage } from "@choco-pi/shared/value-guards";
import type { BoundaryValue } from "../boundary.ts";
import type { CodeModeHostSession } from "./host-session.ts";

export function cancelOperation(session: CodeModeHostSession, id: number): Error {
  const error = requestCancellation(session, id);
  session.rejectOperation(id, error);
  return error;
}

export function requestCancellation(session: CodeModeHostSession, id: number): Error {
  try {
    session.send({ type: "operation/cancel", id });
  } catch {}
  return abortError();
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
