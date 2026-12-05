import type { BoundaryValue } from "../boundary.ts";
import { isBoundaryArray, isObjectValue, isStringValue } from "../boundary.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  createScratchWarner,
  loadScratchGrants,
  scratchDestinations,
} from "@choco-pi/shared/scratch-path";
import {
  type CodeModeToolPreflight,
  type CodeModeToolPreflightCall,
  type CodeModeToolObservation,
  type CodeModeToolObserver,
  isProtocolRequest,
  PREFLIGHT_AVAILABLE_CHANNEL,
  PREFLIGHT_PROTOCOL,
  PREFLIGHT_REQUEST_CHANNEL,
  type PreflightBroker,
} from "./preflight-protocol.ts";
import type { ToolExecutionContext } from "./types.ts";

export type CodeModeToolPreflightRunner = (
  call: CodeModeToolPreflightCall,
) => Promise<readonly string[]>;

export type CodeModeToolObserverRunner = (
  observation: CodeModeToolObservation,
  signal: AbortSignal,
) => Promise<readonly string[]>;

export interface CodeModeToolCompletion {
  readonly toolName: string;
  readonly input: BoundaryValue;
  readonly result: BoundaryValue;
  readonly isError: boolean;
}

interface BrokerRegistration {
  run: CodeModeToolPreflightRunner;
  observe: CodeModeToolObserverRunner;
}

export function registerCodeModePreflightBroker(pi: ExtensionAPI): BrokerRegistration {
  const preflights = new Set<CodeModeToolPreflight>();
  const observers = new Set<CodeModeToolObserver>();
  let active = true;
  let grants: Promise<string[]> | undefined;
  const scratchWarner = createScratchWarner({ grants: () => (grants ??= loadScratchGrants()) });
  const broker: PreflightBroker = {
    protocol: PREFLIGHT_PROTOCOL,
    isActive: () => active,
    register(preflight) {
      if (!active) return () => {};
      preflights.add(preflight);
      return () => preflights.delete(preflight);
    },
    registerObserver(observer) {
      if (!active) return () => {};
      observers.add(observer);
      return () => observers.delete(observer);
    },
  };
  const announce = () => {
    if (active) pi.events.emit(PREFLIGHT_AVAILABLE_CHANNEL, broker);
  };
  pi.events.on(PREFLIGHT_REQUEST_CHANNEL, (value) => {
    if (isProtocolRequest(value)) announce();
  });
  pi.on("session_start", () => {
    grants = undefined;
    scratchWarner.reset();
  });
  pi.on("session_shutdown", () => {
    active = false;
    preflights.clear();
    observers.clear();
  });
  announce();
  return {
    async run(call) {
      const destinations = scratchDestinations(call.toolName, call.input);
      const warnings =
        destinations.length === 0
          ? []
          : await scratchWarner.check({
              sessionId: call.extensionContext.sessionManager.getSessionId(),
              toolName: call.toolName,
              cwd: call.cwd,
              destinations,
            });
      call.signal.throwIfAborted();
      for (const preflight of Array.from(preflights)) {
        call.signal.throwIfAborted();
        const pending = Promise.resolve().then(() => preflight(preflightSnapshot(call)));
        void pending.catch(() => undefined);
        const result = await raceAbort(pending, call.signal);
        call.signal.throwIfAborted();
        if (result?.block !== true) continue;
        const reason = isStringValue(result.reason) ? result.reason.trim() : "";
        throw new Error(reason || `Code Mode nested tool blocked: ${call.toolName}`);
      }
      return warnings;
    },
    async observe(observation, signal) {
      const failures: string[] = [];
      for (const observer of Array.from(observers)) {
        if (signal.aborted) break;
        const failure = await runObserver(observer, observation, signal);
        if (failure !== undefined) failures.push(failure);
      }
      return failures;
    },
  };
}

async function runObserver(
  observer: CodeModeToolObserver,
  observation: CodeModeToolObservation,
  signal: AbortSignal,
): Promise<string | undefined> {
  try {
    const pending = Promise.resolve().then(() => observer(observationSnapshot(observation)));
    void pending.catch(() => undefined);
    await raceAbort(pending, signal);
    return undefined;
  } catch (error) {
    if (signal.aborted) return undefined;
    const message = error instanceof Error ? error.message : String(error);
    return `Code Mode nested tool observer failed after ${observation.toolName}: ${message}`;
  }
}

async function raceAbort<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let onAbort = () => {};
  const aborted = new Promise<void>((resolve) => {
    onAbort = () => {
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  }).then((): never => {
    signal.throwIfAborted();
    throw new Error("Code Mode nested tool preflight aborted");
  });
  try {
    return await Promise.race([pending, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export async function runCodeModeToolPreflight(
  toolName: string,
  input: BoundaryValue,
  context: ToolExecutionContext,
  signal: AbortSignal,
): Promise<readonly string[]> {
  signal.throwIfAborted();
  if (!context.preflight) return [];
  if (!context.toolCallId || !context.extensionContext)
    throw new Error("Code Mode nested tool preflight context is unavailable");
  const warnings = await context.preflight({
    toolName,
    input,
    toolCallId: context.toolCallId,
    cwd: context.cwd,
    extensionContext: context.extensionContext,
    signal,
  });
  signal.throwIfAborted();
  return warnings;
}

export async function runCodeModeToolObservers(
  completion: CodeModeToolCompletion,
  context: ToolExecutionContext,
  signal: AbortSignal,
): Promise<readonly string[]> {
  if (!context.observe || !context.toolCallId || !context.extensionContext) return [];
  try {
    return await context.observe(
      {
        ...completion,
        toolCallId: context.toolCallId,
        cwd: context.cwd,
        extensionContext: context.extensionContext,
      },
      signal,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return [`Code Mode nested tool observers failed after ${completion.toolName}: ${message}`];
  }
}

function preflightSnapshot(call: CodeModeToolPreflightCall): CodeModeToolPreflightCall {
  return Object.freeze({
    ...call,
    input: freezeInput(structuredClone(call.input)),
  });
}

function observationSnapshot(observation: CodeModeToolObservation): CodeModeToolObservation {
  return Object.freeze({
    ...observation,
    input: freezeInput(structuredClone(observation.input)),
    result: freezeInput(structuredClone(observation.result)),
  });
}

function freezeInput(value: BoundaryValue): BoundaryValue {
  if (!value || !isObjectValue(value) || Object.isFrozen(value)) return value;
  if (isBoundaryArray(value)) {
    for (const item of value) freezeInput(item);
  } else {
    for (const item of Object.values(value)) freezeInput(item);
  }
  return Object.freeze(value);
}
