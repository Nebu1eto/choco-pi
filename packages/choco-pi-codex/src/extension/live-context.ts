import { isStaleContextError } from "@choco-pi/shared/lifecycle";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isBoundaryValue, type BoundaryValue } from "@choco-pi/code-mode/runtime-values";

export function isStaleExtensionContextError(error: BoundaryValue): boolean {
  return isStaleContextError(error);
}

export function withLiveCtx<Result>(action: () => Promise<Result>): Promise<Result | undefined>;
export function withLiveCtx<Result>(action: () => Result): Result | undefined;
export function withLiveCtx<Result>(
  action: () => Result | Promise<Result>,
): Result | Promise<Result | undefined> | undefined {
  try {
    const result = action();
    if (result instanceof Promise) {
      return result.catch((cause: unknown) => {
        if (isStaleExtensionContextError(cause)) return undefined;
        throw cause;
      });
    }
    return result;
  } catch (error) {
    if (isBoundaryValue(error) && isStaleExtensionContextError(error)) return undefined;
    throw error;
  }
}

export interface SessionOwner {
  readonly ctx: ExtensionContext;
  readonly sessionId: string;
}

export function captureSessionOwner(ctx: ExtensionContext): SessionOwner {
  return { ctx, sessionId: ctx.sessionManager.getSessionId() };
}

export function ownsSession(owner: SessionOwner): boolean {
  return withLiveCtx(() => owner.ctx.sessionManager.getSessionId() === owner.sessionId) === true;
}
