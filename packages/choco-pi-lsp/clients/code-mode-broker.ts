import { isObjectRecord, type LspBoundaryValue } from "./runtime-guards.ts";

const PREFLIGHT_PROTOCOL = "@howaboua/pi-codex-conversion/code-mode-preflight/v1";
export const PREFLIGHT_REQUEST_CHANNEL = `${PREFLIGHT_PROTOCOL}/request`;
export const PREFLIGHT_AVAILABLE_CHANNEL = `${PREFLIGHT_PROTOCOL}/available`;

/** Minimal event bus used for the Code Mode nested-tool preflight protocol. */
export interface PreflightEventBus {
  on(channel: string, handler: (data: LspBoundaryValue) => void): () => void;
  emit(channel: string, data: LspBoundaryValue): void;
}

/** One nested Code Mode tool invocation as delivered by the broker. */
export interface CodeModeNestedCall {
  readonly toolName: string;
  readonly input: LspBoundaryValue;
  readonly cwd: string;
}

/** A completed nested Code Mode tool invocation as delivered to observers. */
export interface CodeModeNestedCompletion extends CodeModeNestedCall {
  readonly result: LspBoundaryValue;
  readonly isError: boolean;
}

/** Code Mode preflight verdict: a block with a reason, or undefined to allow. */
export type CodeModePreflightResult = { block: true; reason: string } | undefined;

/** Nested-tool preflight registered with the Code Mode broker. */
export type CodeModePreflight = (call: CodeModeNestedCall) => Promise<CodeModePreflightResult>;

/** Nested-tool observer the broker awaits after a nested tool completes. */
export type CodeModeObserver = (completion: CodeModeNestedCompletion) => Promise<void>;

/** Runs a nested-tool hook as the session whose Code Mode call triggered it. */
export type CodeModeSessionRunner = <T>(fn: () => T) => T;

/** Hooks one extension registers with the Code Mode broker. */
export interface CodeModeBrokerHooks {
  readonly preflight: CodeModePreflight;
  readonly observer?: CodeModeObserver;
}

interface PreflightBroker {
  isActive(): boolean;
  register(preflight: CodeModePreflight): () => void;
  registerObserver?: (observer: CodeModeObserver) => () => void;
}

function isPreflightBroker(value: LspBoundaryValue): value is PreflightBroker {
  return (
    isObjectRecord(value) &&
    value.protocol === PREFLIGHT_PROTOCOL &&
    value.isActive instanceof Function &&
    value.register instanceof Function &&
    (value.registerObserver === undefined || value.registerObserver instanceof Function)
  );
}

function registerHooks(broker: PreflightBroker, hooks: CodeModeBrokerHooks): Array<() => void> {
  const registrations = [broker.register(hooks.preflight)];
  if (hooks.observer && broker.registerObserver)
    registrations.push(broker.registerObserver(hooks.observer));
  return registrations;
}

export function subscribeCodeModeBroker(
  events: PreflightEventBus,
  hooks: CodeModeBrokerHooks,
): () => void {
  let broker: PreflightBroker | undefined;
  let registrations: Array<() => void> = [];
  let disposed = false;
  const unregister = () => {
    for (const dispose of registrations) dispose();
    registrations = [];
  };
  const unsubscribe = events.on(PREFLIGHT_AVAILABLE_CHANNEL, (value) => {
    if (disposed || !isPreflightBroker(value) || value === broker) return;
    unregister();
    broker = value;
    registrations = registerHooks(value, hooks);
  });
  events.emit(PREFLIGHT_REQUEST_CHANNEL, { protocol: PREFLIGHT_PROTOCOL });
  return () => {
    if (disposed) return;
    disposed = true;
    unsubscribe();
    unregister();
    broker = undefined;
  };
}
