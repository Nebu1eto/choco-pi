import * as path from "node:path";
import type {
  ExtensionContext,
  ToolResultEvent,
  ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";
import { loadBootstrapClients } from "../clients/bootstrap.ts";
import { resetLSPService } from "../clients/lsp/index.ts";
import { codeModeMutationToolResults } from "../clients/code-mode-tool-results.ts";
import { registerCodeModeReadGuard } from "../clients/code-mode-read-guard.ts";
import { handleToolCall } from "../clients/runtime-tool-call.ts";
import { agentBehaviorCallbacks, handleToolResult } from "../clients/runtime-tool-result.ts";
import { isString } from "../clients/runtime-guards.ts";
import { loadProjectLensConfig } from "../clients/project-lsp-config.ts";
import { setAmbientAbortSignal } from "../clients/safe-spawn.ts";
import { logLatency } from "../clients/latency-logger.ts";
import {
  publishCodeExplorationGateActive,
  registerCodeExplorationPreflight,
} from "../clients/code-exploration-gate.ts";
import type { ExtensionActivation } from "./activation.ts";
import { ensureLSPConfigInitialized } from "./process-state.ts";
import { dbg, getStableSessionId } from "./shared.ts";

type ToolResultDispatchEvent = ToolResultEvent;

type DispatchedToolResult =
  | ToolResultDispatchEvent
  | ReturnType<typeof codeModeMutationToolResults>[number];

function logEditResultReceived(dispatchEvent: DispatchedToolResult, index: number): void {
  if (dispatchEvent.toolName !== "edit" && dispatchEvent.toolName !== "write") return;
  const inputPath = dispatchEvent.input?.path;
  logLatency({
    type: "phase",
    phase: "tool_result_received",
    filePath: isString(inputPath) ? inputPath : "<unknown>",
    durationMs: 0,
    metadata: {
      toolName: dispatchEvent.toolName,
      nestedCodeMode: index > 0,
    },
  });
}

type ToolResultOutcome = Awaited<ReturnType<typeof handleToolResult>>;

async function loadEditedFileProjectConfig(
  dispatchEvent: DispatchedToolResult,
  cwd: string,
): Promise<void> {
  const inputPath = dispatchEvent.input?.path;
  const startDir = isString(inputPath) ? path.dirname(path.resolve(cwd, inputPath)) : cwd;
  await loadProjectLensConfig(startDir);
}

interface NestedToolResults {
  outerResult: ToolResultOutcome;
  nestedContent: NonNullable<ToolResultEventResult["content"]>;
  nestedIsError: boolean;
}

function mergeToolResults(
  event: ToolResultDispatchEvent,
  results: NestedToolResults,
): ToolResultOutcome | ToolResultEventResult {
  const { outerResult, nestedContent, nestedIsError } = results;
  if (nestedContent.length === 0) return outerResult;
  return {
    content: [...(outerResult?.content ?? event.content), ...nestedContent],
    isError: outerResult?.isError === true || nestedIsError || undefined,
  };
}

async function dispatchToolResults(
  activation: ExtensionActivation,
  event: ToolResultDispatchEvent,
  dispatchEvents: DispatchedToolResult[],
  ctx: ExtensionContext,
): Promise<ToolResultOutcome | ToolResultEventResult> {
  const { runtime, cacheManager, getLensFlag, getLensFlagSource } = activation;
  const { biomeClient, ruffClient, metricsClient, agentBehaviorClient } =
    await loadBootstrapClients();
  const results: NestedToolResults = {
    outerResult: undefined,
    nestedContent: [],
    nestedIsError: false,
  };
  for (const [index, dispatchEvent] of dispatchEvents.entries()) {
    logEditResultReceived(dispatchEvent, index);
    await loadEditedFileProjectConfig(dispatchEvent, ctx.cwd);
    const result = await handleToolResult({
      event: dispatchEvent,
      getFlag: (name: string, filePath?: string) => getLensFlag(name, filePath),
      getFlagSource: (name: string, filePath?: string) => getLensFlagSource(name, filePath),
      dbg,
      runtime,
      cacheManager,
      biomeClient,
      ruffClient,
      metricsClient,
      resetLSPService,
      readGuard: runtime.readGuard,
      ...agentBehaviorCallbacks(agentBehaviorClient),
      sessionId: getStableSessionId(ctx),
    });
    if (index === 0) {
      results.outerResult = result;
    } else if (result) {
      results.nestedContent.push(...result.content.slice(dispatchEvent.content.length));
      results.nestedIsError ||= result.isError === true;
    }
  }
  return mergeToolResults(event, results);
}

function registerNestedToolGuards(activation: ExtensionActivation): () => void {
  const { pi, runtime, cacheManager, codeExplorationGate, activationState, getLensFlag } =
    activation;
  const disposeExplorationGate = registerCodeExplorationPreflight(pi.events, codeExplorationGate);
  const disposeReadGuard = registerCodeModeReadGuard(pi.events, {
    isLensEnabled: () => activationState.lensEnabled,
    getFlag: (name: string) => getLensFlag(name),
    dbg,
    runtime,
    cacheManager,
    ensureLSPConfigInitialized,
    updateLspStatus: activation.updateLspStatus,
    resetLSPService,
    noteEditBlocked: (toolName, input, cwd) => {
      codeExplorationGate.recordEditBlocked(toolName, input, cwd);
    },
  });
  return () => {
    disposeExplorationGate();
    disposeReadGuard();
  };
}

export function registerToolHooks(activation: ExtensionActivation): void {
  const {
    pi,
    runtime,
    cacheManager,
    codeExplorationGate,
    activationState,
    getLensFlag,
    rememberOwnEventCtx,
    updateLspStatus,
    updateRuntimeIdentityFromCtx,
  } = activation;
  const gateWarnings = new Map<string, string>();
  const disposeNestedGuards = registerNestedToolGuards(activation);
  const unpublishGate = publishCodeExplorationGateActive(codeExplorationGate);
  pi.on("session_start", () => {
    codeExplorationGate.reset();
    gateWarnings.clear();
  });
  pi.on("session_shutdown", () => {
    codeExplorationGate.reset();
    gateWarnings.clear();
    disposeNestedGuards();
    unpublishGate();
  });
  pi.on("tool_call", async (event, ctx) => {
    const generation = codeExplorationGate.generation;
    const toolName = event.toolName;
    const toolInput = event.input;
    const callCwd = ctx.cwd;
    const verdict = await codeExplorationGate.check({
      toolName,
      input: toolInput,
      cwd: callCwd,
    });
    if (verdict.action === "block") return { block: true, reason: verdict.reason };
    if (verdict.action === "warn") {
      if (gateWarnings.size >= 256) gateWarnings.clear();
      gateWarnings.set(event.toolCallId, verdict.reason);
    }
    const result = await handleToolCall({
      event,
      ctx,
      lensEnabled: activationState.lensEnabled,
      getFlag: (name: string) => getLensFlag(name),
      dbg,
      runtime,
      cacheManager,
      ensureLSPConfigInitialized,
      updateLspStatus,
      resetLSPService,
    });
    if (result && codeExplorationGate.generation === generation)
      codeExplorationGate.recordEditBlocked(toolName, toolInput, callCwd, generation);
    return result;
  });

  pi.on("tool_result", async (event, ctx) => {
    rememberOwnEventCtx(ctx);
    if (!activationState.lensEnabled) return;
    updateRuntimeIdentityFromCtx(ctx);
    setAmbientAbortSignal(ctx?.signal);
    const nestedMutations = codeModeMutationToolResults(
      event,
      ctx?.cwd ?? runtime.projectRoot ?? process.cwd(),
    );
    const dispatchEvents = [event, ...nestedMutations];
    try {
      return await dispatchToolResults(activation, event, dispatchEvents, ctx);
    } finally {
      setAmbientAbortSignal(undefined);
    }
  });
  pi.on("tool_result", (event) => {
    const warning = gateWarnings.get(event.toolCallId);
    if (warning === undefined) return undefined;
    gateWarnings.delete(event.toolCallId);
    return { content: [...event.content, { type: "text", text: warning }] };
  });
}
