import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isStaleContextError } from "@choco-pi/shared/lifecycle";
import { errorMessage } from "@choco-pi/shared/value-guards";
import { registerCodeMode } from "./adapter/code-mode.ts";
import type { CodeModeHost, CodeModeToolConfig } from "./adapter/code-mode/ports.ts";
import { memoizedImport } from "./memoized-import.ts";
import { registerApplyPatchDisplayBroker } from "./tools/apply-patch/display-broker.ts";
import { clearApplyPatchRenderState } from "./tools/apply-patch/render-state.ts";
import { resetRegisteredToolCapture } from "./tools/code-mode/registered-tool-bridge.ts";
import type { CodeModeRegistration } from "./tools/code-mode/tools.ts";
import { createExecCommandTracker, type ExecCommandTracker } from "./tools/exec/command-state.ts";
import { createLazyExecSessionManager } from "./tools/exec/lazy-session-manager.ts";
import type { ExecSessionManager } from "./tools/exec/session-manager.ts";
import { getBundledToolBinaryPath } from "./tools/native/binary.ts";
import type { BoundaryValue } from "./tools/boundary.ts";

const loadBash = memoizedImport(() => import("./shell/bash.ts"));

export const STANDALONE_CODE_MODE_TOOL_NAMES: readonly string[] = ["exec", "wait"];

const CODE_MODE_OWNED_TOOL_NAMES: readonly string[] = [
  ...STANDALONE_CODE_MODE_TOOL_NAMES,
  "notebook",
  "exec_command",
  "write_stdin",
  "apply_patch",
  "view_image",
];

const REPLACED_DIRECT_TOOL_NAMES: readonly string[] = [
  "read",
  "bash",
  "powershell",
  "edit",
  "write",
];

export const DEFAULT_STANDALONE_CODE_MODE_CONFIG: CodeModeToolConfig = {
  tools: { customRustBinariesDir: "", viewImageFallback: false },
  ui: { toolRenaming: true, compactTools: false, codeModeDetails: false },
  notebook: { maxHeapMiB: 4_096 },
};

export interface StandaloneCodeMode {
  host: CodeModeHost;
  registration: CodeModeRegistration;
  activate(): void;
}

function withLiveCtx<Result>(action: () => Result): Result | undefined {
  try {
    return action();
  } catch (error) {
    if (isStaleContextError(error)) return undefined;
    throw error;
  }
}

function isAbortError(error: BoundaryValue): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.name === "ABORT_ERR");
}

export function standaloneCodeModeActiveTools(activeTools: readonly string[]): string[] {
  const preserved = activeTools.filter(
    (name) =>
      !CODE_MODE_OWNED_TOOL_NAMES.includes(name) && !REPLACED_DIRECT_TOOL_NAMES.includes(name),
  );
  return [...STANDALONE_CODE_MODE_TOOL_NAMES, ...preserved];
}

function withoutCodeModeTools(names: readonly string[]): string[] {
  return names.filter((name) => !CODE_MODE_OWNED_TOOL_NAMES.includes(name));
}

function addedSince(observed: readonly string[], current: readonly string[]): string[] | undefined {
  const observedNames = new Set(observed);
  const currentNames = new Set(current);
  if ([...observedNames].some((name) => !currentNames.has(name))) return undefined;
  if (current.some((name) => REPLACED_DIRECT_TOOL_NAMES.includes(name))) return undefined;
  return [...currentNames].filter((name) => !observedNames.has(name));
}

function refreshStandalonePermissionSnapshot(
  previous: readonly string[] | undefined,
  lastObserved: readonly string[] | undefined,
  active: readonly string[],
): string[] {
  if (previous === undefined || lastObserved === undefined) return withoutCodeModeTools(active);
  const added = addedSince(lastObserved, active);
  if (added === undefined) return withoutCodeModeTools(active);
  const extended = [...previous];
  for (const name of withoutCodeModeTools(added)) if (!extended.includes(name)) extended.push(name);
  return extended;
}

interface StandaloneLifecycle {
  pi: ExtensionAPI;
  host: CodeModeHost;
  registration: CodeModeRegistration;
  tracker: ExecCommandTracker;
  sessions: ExecSessionManager;
  generation: number;
  lastObserved: string[] | undefined;
}

export async function registerStandaloneCodeMode(
  pi: ExtensionAPI,
  config: CodeModeToolConfig = DEFAULT_STANDALONE_CODE_MODE_CONFIG,
): Promise<StandaloneCodeMode> {
  registerApplyPatchDisplayBroker(pi);
  const tracker = createExecCommandTracker();
  const sessions = createLazyExecSessionManager({
    env: { ...process.env },
    bridgeBinaryPath: () =>
      getBundledToolBinaryPath("exec_bridge", {}, config.tools.customRustBinariesDir),
  });
  const host: CodeModeHost = {
    state: { config, executionMode: "code", previousToolNames: undefined },
    tracker,
    sessions,
    codeMode: {
      policy: { isActive: () => true, executionKind: () => "code" },
    },
  };
  const registration = await registerCodeMode(pi, host);
  sessions.onSessionExit((sessionId) => {
    tracker.recordSessionFinished(sessionId);
  });
  const lifecycle: StandaloneLifecycle = {
    pi,
    host,
    registration,
    tracker,
    sessions,
    generation: 0,
    lastObserved: undefined,
  };
  const activate = (): void => {
    activateStandaloneTools(lifecycle);
  };
  registerStandaloneSessionHandlers(lifecycle, activate);
  return { host, registration, activate };
}

function activateStandaloneTools(lifecycle: StandaloneLifecycle): void {
  const { pi, host } = lifecycle;
  const active = pi.getActiveTools();
  host.state.previousToolNames = refreshStandalonePermissionSnapshot(
    host.state.previousToolNames,
    lifecycle.lastObserved,
    active,
  );
  const next = standaloneCodeModeActiveTools(active);
  if (next.length !== active.length || next.some((name, index) => name !== active[index])) {
    pi.setActiveTools(next);
    lifecycle.lastObserved = pi.getActiveTools();
  } else {
    lifecycle.lastObserved = [...active];
  }
}

function prepareStandaloneHost(lifecycle: StandaloneLifecycle, ctx: ExtensionContext): void {
  const prepGeneration = lifecycle.generation;
  const preparation = withLiveCtx(() => lifecycle.registration.prepare(ctx));
  if (!preparation) return;
  void preparation.catch((cause: unknown) => {
    if (lifecycle.generation !== prepGeneration) return;
    if (isAbortError(cause) || isStaleContextError(cause)) return;
    withLiveCtx(() => {
      ctx.ui.notify(`Code Mode host setup failed: ${errorMessage(cause)}`, "error");
    });
  });
}

function registerStandaloneSessionHandlers(
  lifecycle: StandaloneLifecycle,
  activate: () => void,
): void {
  const { pi, registration, sessions, tracker } = lifecycle;
  const refresh = (ctx: ExtensionContext): void => {
    activate();
    prepareStandaloneHost(lifecycle, ctx);
  };
  pi.on("session_start", async (_event, ctx) => {
    const owned = ++lifecycle.generation;
    const { initializeBashParser } = await loadBash();
    if (owned !== lifecycle.generation) return;
    initializeBashParser();
    sessions.setBaseEnv({ ...process.env });
    tracker.clear();
    clearApplyPatchRenderState();
    refresh(ctx);
  });
  pi.on("model_select", (_event, ctx) => {
    lifecycle.generation += 1;
    refresh(ctx);
  });
  pi.on("session_tree", async (_event, ctx) => {
    const owned = ++lifecycle.generation;
    await registration.shutdownHost();
    if (owned !== lifecycle.generation) return;
    refresh(ctx);
  });
  pi.on("session_before_switch", (_event, ctx) => {
    resetRegisteredToolCapture(ctx);
  });
  pi.on("session_before_fork", (_event, ctx) => {
    resetRegisteredToolCapture(ctx);
  });
  pi.on("session_shutdown", async (_event, ctx) => {
    lifecycle.generation += 1;
    resetRegisteredToolCapture(ctx);
    const results = await Promise.allSettled([sessions.shutdown(), registration.shutdown()]);
    throwShutdownFailures(results);
  });
}

function throwShutdownFailures(results: PromiseSettledResult<void>[]): void {
  const failures = results.flatMap((result): unknown[] =>
    result.status === "rejected" ? [result.reason] : [],
  );
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "Code Mode shutdown failed");
}
