import type { RuntimeValue } from "../tools/runtime-values.ts";
import { installConsoleGuard, withConsoleCaptureWindows } from "../clients/extension-log.ts";
import { wireUserNotifier } from "../clients/user-notify.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { RuntimeValue as HostValue } from "@choco-pi/shared/runtime-values";
import { type HostPorts } from "../clients/host-ports.ts";
import { AstGrepClient } from "../clients/ast-grep-client.ts";
import { CacheManager } from "../clients/cache-manager.ts";
import { ContextInjectionHistory } from "../clients/context-injection-history.ts";
import { CodeExplorationGate } from "../clients/code-exploration-gate.ts";
import { type PersistedWidgetState, setRenderCallback } from "../clients/widget-state.ts";
import type { PersistedReadGuardState } from "../clients/read-guard.ts";
import { registerReadBridge } from "../clients/read-bridge.ts";
import { isExternalOrVendorFile } from "../clients/path-utils.ts";
import { isPathIgnoredByLoadedProject } from "../clients/file-utils.ts";
import {
  readPiLensGlobalConfigAsync,
  resolvePiLensFlag,
  resolvePiLensFlagWithSource,
  type PiLensGlobalConfig,
} from "../clients/lsp-config.ts";
import { LENS_FLAGS } from "../clients/lsp-flag-registry.ts";
import { loadPiLensProjectConfig } from "../clients/project-lsp-config.ts";
import { initLensEventsGetter } from "../clients/lsp-events.ts";
import { wireBusEmitterGetter } from "../clients/bus-publish.ts";
import { wireDiagnosticsBusEmitterGetter } from "../clients/diagnostics-publish.ts";
import { wireDispositionBusEmitterGetter } from "../clients/disposition-publish.ts";
import { wireFormatEventsBusEmitterGetter } from "../clients/format-events-publish.ts";
import { wireAgentNudgeSubscriber } from "../clients/agent-nudge.ts";
import { readHostModelIdentity, RuntimeCoordinator } from "../clients/runtime-coordinator.ts";
import { initI18n } from "../i18n.ts";
import { createHostPorts } from "./host-ports.ts";
import { processState, rememberEventCtx } from "./process-state.ts";
import { dbg } from "./shared.ts";
import {
  createLensWidgetMount,
  createLspStatusUpdaters,
  type LensWidgetMount,
  type LensWidgetUi,
  type LspStatusUpdaters,
} from "./widget-status.ts";

export interface ActivationState {
  ownEventCtx: ExtensionContext | undefined;
  renderInvalidator: (() => void) | undefined;
  lensEnabled: boolean;
  contextInjectionEnabled: boolean;
  lensWidgetVisible: boolean;
  mountedLensWidgetUi: LensWidgetUi | undefined;
  widgetMountFailureLogged: boolean;
  pendingForkSnapshot: PersistedWidgetState | undefined;
  pendingForkReadGuard: PersistedReadGuardState | undefined;
  sessionToken: number;
}

export interface ExtensionActivation {
  readonly pi: ExtensionAPI;
  readonly hostPorts: HostPorts;
  readonly runtime: RuntimeCoordinator;
  readonly contextInjectionHistory: ContextInjectionHistory<{ role: string; content: unknown }>;
  readonly astGrepClient: AstGrepClient;
  readonly cacheManager: CacheManager;
  readonly codeExplorationGate: CodeExplorationGate;
  readonly activationState: ActivationState;
  readonly getLensFlag: (name: string, editedFilePath?: string) => boolean | string | undefined;
  readonly getLensFlagSource: (
    name: string,
    editedFilePath?: string,
  ) => ReturnType<typeof resolvePiLensFlagWithSource>["source"];
  readonly rememberOwnEventCtx: (ctx: ExtensionContext | undefined) => void;
  readonly refreshCtxDerivedPlumbing: () => void;
  readonly updateLspStatus: LspStatusUpdaters["updateLspStatus"];
  readonly captureLspStatusRepaint: LspStatusUpdaters["captureLspStatusRepaint"];
  readonly mountLensWidget: LensWidgetMount["mountLensWidget"];
  readonly unmountLensWidget: LensWidgetMount["unmountLensWidget"];
  readonly updateRuntimeIdentityFromCtx: (ctx: RuntimeValue) => void;
}

function initialActivationState(): ActivationState {
  return {
    ownEventCtx: undefined,
    renderInvalidator: undefined,
    lensEnabled: false,
    contextInjectionEnabled: false,
    lensWidgetVisible: false,
    mountedLensWidgetUi: undefined,
    widgetMountFailureLogged: false,
    pendingForkSnapshot: undefined,
    pendingForkReadGuard: undefined,
    sessionToken: 0,
  };
}

function createCtxDerivedPlumbingRefresher(
  hostPorts: HostPorts,
  activationState: ActivationState,
): () => void {
  return () => {
    wireUserNotifier(hostPorts);
    const getLiveEmit = () => ({
      emit: (channel: string, payload: HostValue) => {
        hostPorts.emit.bus(channel, payload);
      },
      ctx: activationState.ownEventCtx,
    });
    initLensEventsGetter(getLiveEmit);
    wireBusEmitterGetter(getLiveEmit);
    wireDiagnosticsBusEmitterGetter(getLiveEmit);
    wireDispositionBusEmitterGetter(getLiveEmit);
    wireFormatEventsBusEmitterGetter(getLiveEmit);
    setRenderCallback(() => {
      hostPorts.render.invalidate();
    });
  };
}

function registerLensFlags(pi: ExtensionAPI): void {
  for (const spec of LENS_FLAGS) {
    pi.registerFlag(spec.name, {
      description: spec.description,
      type: "boolean",
      default: spec.default,
    });
  }
}

function createLensFlagResolvers(
  pi: ExtensionAPI,
  runtime: RuntimeCoordinator,
  globalConfig: PiLensGlobalConfig | undefined,
) {
  const resolveWithSource = (name: string, editedFilePath?: string) =>
    resolvePiLensFlagWithSource(
      name,
      pi.getFlag(name),
      globalConfig,
      loadPiLensProjectConfig(runtime.projectRoot),
      editedFilePath,
      runtime.projectRoot,
    );
  function getLensFlag(name: string, editedFilePath?: string): boolean | string | undefined {
    return resolvePiLensFlag(
      name,
      pi.getFlag(name),
      globalConfig,
      loadPiLensProjectConfig(runtime.projectRoot),
      editedFilePath,
      runtime.projectRoot,
    );
  }
  function getLensFlagSource(
    name: string,
    editedFilePath?: string,
  ): ReturnType<typeof resolvePiLensFlagWithSource>["source"] {
    return resolveWithSource(name, editedFilePath).source;
  }
  return { globalConfig, getLensFlag, getLensFlagSource };
}

function registerReadBridgeOnce(
  runtime: RuntimeCoordinator,
  getLensFlag: (name: string) => boolean | string | undefined,
): void {
  processState.readBridgeGetFlag = getLensFlag;
  if (processState.readBridgeRegistered) return;
  processState.readBridgeRegistered = true;
  registerReadBridge({
    getReadGuard: () => runtime.readGuard,
    getTurnIndex: () => runtime.turnIndex,
    peekWriteIndex: () => runtime.peekWriteIndex(),
    isRecordable(filePath: string): boolean {
      if (processState.readBridgeGetFlag?.("no-read-guard")) return false;
      if (isPathIgnoredByLoadedProject(filePath, runtime.projectRoot, false)) return false;
      if (isExternalOrVendorFile(filePath, runtime.projectRoot)) return false;
      return true;
    },
  });
}

export async function createActivation(
  hostPi: ExtensionAPI,
  runtime: RuntimeCoordinator,
): Promise<ExtensionActivation> {
  const pi = withConsoleCaptureWindows(hostPi);
  const contextInjectionHistory = new ContextInjectionHistory<{ role: string; content: unknown }>();
  const activationState = initialActivationState();
  const rememberOwnEventCtx = (ctx: ExtensionContext | undefined): void => {
    if (!ctx) return;
    activationState.ownEventCtx = ctx;
    rememberEventCtx(ctx);
  };
  const hostPorts = createHostPorts(pi, {
    getContext: () => processState.latestEventCtx,
    getProjectRoot: () => runtime.projectRoot,
    getRenderInvalidator: () => activationState.renderInvalidator,
  });
  installConsoleGuard();
  initI18n(pi);
  const refreshCtxDerivedPlumbing = createCtxDerivedPlumbingRefresher(hostPorts, activationState);
  refreshCtxDerivedPlumbing();
  wireAgentNudgeSubscriber({
    events: pi.events,
    getReadGuard: () => runtime.readGuard,
    dbg,
  });
  const astGrepClient = new AstGrepClient();
  const cacheManager = new CacheManager();
  const codeExplorationGate = new CodeExplorationGate({
    isEnabled: () => activationState.lensEnabled,
    getTurn: () => runtime.turnIndex,
    getActiveTools: () => pi.getActiveTools(),
    getRegisteredTools: () => pi.getAllTools().map((tool) => tool.name),
  });

  registerLensFlags(pi);
  const { globalConfig, getLensFlag, getLensFlagSource } = createLensFlagResolvers(
    pi,
    runtime,
    await readPiLensGlobalConfigAsync(),
  );
  const { updateLspStatus, captureLspStatusRepaint } = createLspStatusUpdaters(getLensFlag);

  activationState.lensEnabled = !getLensFlag("no-lens");
  registerReadBridgeOnce(runtime, getLensFlag);
  activationState.contextInjectionEnabled = !getLensFlag("no-lens-context");
  activationState.lensWidgetVisible = globalConfig?.widget?.visible !== false;
  activationState.widgetMountFailureLogged = false;

  const { mountLensWidget, unmountLensWidget } = createLensWidgetMount(hostPorts, activationState);

  const updateRuntimeIdentityFromCtx = (ctx: RuntimeValue): void => {
    runtime.setTelemetryIdentity(readHostModelIdentity(ctx));
  };

  return {
    pi,
    hostPorts,
    runtime,
    contextInjectionHistory,
    astGrepClient,
    cacheManager,
    codeExplorationGate,
    activationState,
    getLensFlag,
    getLensFlagSource,
    rememberOwnEventCtx,
    refreshCtxDerivedPlumbing,
    updateLspStatus,
    captureLspStatusRepaint,
    mountLensWidget,
    unmountLensWidget,
    updateRuntimeIdentityFromCtx,
  };
}
