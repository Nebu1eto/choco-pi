import type {
  AgentToolResult,
  AgentToolUpdateCallback,
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import { AGENT_TOOL_NAMES, type ActParams, type UiAction } from "../contract.ts";
import { assertAppAllowed, ensureAppPolicyReady, retryFailedHostLookup } from "../app-policy.ts";
import { loadComputerUseConfig, runWithComputerUseConfig } from "../config.ts";
import { isJsonObject, isString, type JsonObject } from "../json.ts";
import { applyOutputEnvelope, boundToolError, clearStoredOutputs } from "../output.ts";
import { toFiniteNumber } from "../platform/coerce.ts";
import {
  currentSessionScope,
  resetSessionScope,
  runInSessionScope,
  sessionScopeFor,
  StaleResourceStateError,
  type SessionScope,
} from "../runtime.ts";
import { actionLabel } from "../tool-params.ts";
import { performBrowserTransaction } from "./browser-actions.ts";
import { isKeyboardUiAction, performDesktopTransaction } from "./desktop-actions.ts";
import { performObserve } from "./observation.ts";
import {
  decodePersistedToolDetails,
  type PersistedDesktopObservation,
} from "./persisted-details.ts";
import {
  AUTO_OBSERVE_TOOLS,
  OBSERVATION_REQUIRED_MUTATIONS,
  clearSessionRootRefs,
  desktopResourceKey,
  ensureReady,
  observationRefreshRequired,
  operationState,
  persistOperation,
  registerComputerUseSession,
  resourceScheduler,
  runtimeState,
  savedStates,
  sessionKeyOf,
  staleObservation,
  throwIfAborted,
  trimOrUndefined,
} from "./state-store.ts";
import { windowRecordIdentity } from "./targets.ts";
import type {
  BrowserObservationDetails,
  ComputerUseDetails,
  TerminalBrowserActionDetails,
  TerminalDesktopActionDetails,
  WindowRefRecord,
} from "./types.ts";

function assertKeyboardTakesNoPoint(action: UiAction): void {
  if (!isKeyboardUiAction(action) || (action.x === undefined && action.y === undefined)) return;
  throw new Error(
    `${actionLabel(action.action)} does not take x/y: keyboard input goes to a focused control, not a point. Click the point first and then send ${actionLabel(action.action)} without ref, or pass the control's ref.`,
  );
}

function assertSingleTarget(action: UiAction): void {
  const hasRef = Boolean(trimOrUndefined(action.ref));
  const hasX = Number.isFinite(action.x);
  const hasY = Number.isFinite(action.y);
  if (hasX !== hasY)
    throw new Error(`${actionLabel(action.action)} coordinates require both x and y.`);
  const hasPoint = hasX && hasY;
  if ((action.action === "click" || action.action === "moveMouse") && hasRef === hasPoint) {
    throw new Error(
      `${actionLabel(action.action)} requires exactly one target: ref or x/y coordinates.`,
    );
  }
  if (action.action === "press" && !hasRef) throw new Error("press requires an actionable ref.");
}

function assertScrollHasDelta(action: UiAction): void {
  if (action.action !== "scroll") return;
  if (toFiniteNumber(action.scrollX, 0) !== 0 || toFiniteNumber(action.scrollY, 0) !== 0) return;
  throw new Error("scroll requires a non-zero scroll_x or scroll_y delta.");
}

function assertClickCountInRange(action: UiAction): void {
  const count = action.clickCount;
  if (count === undefined) return;
  if (Number.isInteger(count) && count >= 1 && count <= 3) return;
  throw new Error("click_count must be an integer from 1 to 3.");
}

export function validateActionTarget(action: UiAction): void {
  assertKeyboardTakesNoPoint(action);
  assertSingleTarget(action);
  assertScrollHasDelta(action);
  assertClickCountInRange(action);
}

export async function performAct(
  params: ActParams,
  signal?: AbortSignal,
  ctx?: ExtensionContext,
): Promise<
  AgentToolResult<
    | ComputerUseDetails
    | TerminalDesktopActionDetails
    | BrowserObservationDetails
    | TerminalBrowserActionDetails
  >
> {
  const actions = Array.isArray(params.actions) ? params.actions : [];
  if (actions.length === 0) throw new Error("act_ui.actions must contain at least one action.");
  if (actions.length > 20) throw new Error("act_ui supports at most 20 actions per transaction.");
  for (const action of actions) validateActionTarget(action);
  if (operationState().contextId) return performBrowserTransaction(params, actions, signal);
  return performDesktopTransaction(params, actions, signal, ctx);
}

export async function executeTool<T>(
  tool: string,
  ctx: ExtensionContext,
  params: RuntimeValue,
  signal: AbortSignal | undefined,
  run: () => Promise<T>,
): Promise<T> {
  const sessionKey = sessionKeyOf(ctx);
  const cwd = ctx.cwd;
  registerComputerUseSession(sessionKey);
  const scope = sessionScopeFor(sessionKey);
  const loaded = await loadComputerUseConfig(cwd);
  if (scope.retired) throw new Error(`${tool}: the Pi session ended before the call started.`);
  return runWithComputerUseConfig(loaded, async () =>
    runInSessionScope(scope, async () => executeToolInScope(tool, ctx, params, signal, run)),
  );
}

function optionalStringParam(params: RuntimeValue, key: string): string | undefined {
  if (!isJsonObject(params)) return undefined;
  const value = params[key];
  return isString(value) ? value : undefined;
}

async function executeToolInScope<T>(
  tool: string,
  ctx: ExtensionContext,
  params: RuntimeValue,
  signal: AbortSignal | undefined,
  run: () => Promise<T>,
): Promise<T> {
  const outputRef = trimOrUndefined(optionalStringParam(params, "ref"))?.startsWith("@o") === true;
  const requestedStateId = outputRef
    ? undefined
    : trimOrUndefined(optionalStringParam(params, "stateId"));
  const stateRecord = requestedStateId ? savedStates.get(requestedStateId) : undefined;
  if (requestedStateId && !stateRecord) {
    if (OBSERVATION_REQUIRED_MUTATIONS.has(tool)) {
      throw observationRefreshRequired(tool, "missing", {}, requestedStateId);
    }
    throw new Error(
      `State '${requestedStateId}' is unavailable or was evicted. Observe the root again.`,
    );
  }
  const operation = savedStates.hydrate(stateRecord);
  if (OBSERVATION_REQUIRED_MUTATIONS.has(tool)) {
    if (!operation.currentCapture) {
      throw observationRefreshRequired(tool, "missing", operation, requestedStateId);
    }
    const stale = staleObservation(stateRecord);
    if (stale) throw observationRefreshRequired(tool, "stale", operation, requestedStateId, stale);
  }
  return savedStates.operations.run(operation, async () => {
    await resourceScheduler.read("session-lifecycle", async () => {
      await ensureReady(ctx, signal);
    });
    throwIfAborted(signal);
    await ensureAppPolicyReady();
    throwIfAborted(signal);
    if (operation.currentTarget && !operation.contextId) assertAppAllowed(operation.currentTarget);
    if (AUTO_OBSERVE_TOOLS.has(tool) && !operation.currentCapture) {
      await performObserve({ mode: "semantic" }, signal);
      throwIfAborted(signal);
    }
    let result: T;
    try {
      result = await run();
    } catch (error) {
      if (OBSERVATION_REQUIRED_MUTATIONS.has(tool) && error instanceof StaleResourceStateError) {
        throw observationRefreshRequired(tool, "stale", operation, requestedStateId, error);
      }
      throw error;
    }
    persistOperation(operation);
    return result;
  });
}

export function makeToolExecutor<P, D>(
  tool: string,
  perform: (
    params: P,
    signal: AbortSignal | undefined,
    ctx: ExtensionContext,
  ) => Promise<AgentToolResult<D>>,
) {
  return async (
    _toolCallId: string,
    params: P,
    signal: AbortSignal | undefined,
    _onUpdate: AgentToolUpdateCallback<D> | undefined,
    ctx: ExtensionContext,
  ): Promise<AgentToolResult<D>> => {
    let owner: SessionScope = currentSessionScope();
    try {
      owner = sessionScopeFor(sessionKeyOf(ctx));
      return applyOutputEnvelope(
        tool,
        await executeTool(tool, ctx, params, signal, () => perform(params, signal, ctx)),
        owner,
      );
    } catch (error) {
      throw boundToolError(tool, error, owner);
    }
  };
}

export function beginComputerUseSession(ctx: ExtensionContext): SessionScope {
  const sessionKey = sessionKeyOf(ctx);
  clearStoredOutputs(sessionKey);
  registerComputerUseSession(sessionKey);
  retryFailedHostLookup();
  const scope = resetSessionScope(sessionKey);
  runInSessionScope(scope, () => {
    reconstructStateFromBranch(ctx);
  });
  return scope;
}

function persistedToolDetails(entry: SessionEntry): JsonObject | undefined {
  if (entry.type !== "message") return undefined;
  const message = entry.message;
  if (message.role !== "toolResult" || !isString(message.toolName)) return undefined;
  if (!AGENT_TOOL_NAMES.has(message.toolName)) return undefined;
  const details: unknown = message.details;
  return isJsonObject(details) ? details : undefined;
}

function restoreWindowRefs(windows: WindowRefRecord[]): void {
  for (const record of windows) {
    runtimeState.windowRefs.set(record.ref, record);
    runtimeState.windowRefByIdentity.set(windowRecordIdentity(record), record.ref);
    const match = /^@r(\d+)$/.exec(record.ref);
    if (match)
      runtimeState.nextRootRefIndex = Math.max(runtimeState.nextRootRefIndex, Number(match[1]) + 1);
  }
}

function restoreDesktopState(
  observation: PersistedDesktopObservation,
  restoredResources: Set<string>,
): void {
  const { target, capture, outline, note } = observation;
  const resourceKey = desktopResourceKey(target);
  if (restoredResources.has(resourceKey)) return;
  const epoch = 0;
  resourceScheduler.restoreEpoch(resourceKey, epoch);
  savedStates.set({
    stateId: capture.stateId,
    resourceKey,
    epoch,
    value: {
      kind: "desktop",
      target,
      capture,
      outline,
      look: {
        lookId: outline.lookId,
        capturedAt: capture.timestamp / 1000,
        window: {
          windowId: target.windowId,
          framePoints: { x: 0, y: 0, w: capture.width, h: capture.height },
          scaleFactor: capture.scaleFactor,
          isModal: false,
          role: "",
          subrole: "",
        },
        image: { jpegBase64: "", width: capture.width, height: capture.height },
        timings: {},
      },
      note,
    },
  });
  restoredResources.add(resourceKey);
}

export function reconstructStateFromBranch(ctx: ExtensionContext): void {
  savedStates.clear();
  clearSessionRootRefs();
  const restoredResources = new Set<string>();
  for (const entry of [...ctx.sessionManager.getBranch()].reverse()) {
    const details = persistedToolDetails(entry);
    const decoded = details ? decodePersistedToolDetails(details) : undefined;
    if (decoded?.kind === "roots") restoreWindowRefs(decoded.windows);
    else if (decoded?.kind === "desktop")
      restoreDesktopState(decoded.observation, restoredResources);
  }
}
