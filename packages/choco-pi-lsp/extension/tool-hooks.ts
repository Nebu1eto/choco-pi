import { loadBootstrapClients } from "../clients/bootstrap.ts";
import { resetLSPService } from "../clients/lsp/index.ts";
import { codeModeMutationToolResults } from "../clients/code-mode-tool-results.ts";
import { handleToolCall } from "../clients/runtime-tool-call.ts";
import { handleToolResult } from "../clients/runtime-tool-result.ts";
import { setAmbientAbortSignal } from "../clients/safe-spawn.ts";
import { logLatency } from "../clients/latency-logger.ts";
import {
  publishCodeExplorationGateActive,
  registerCodeExplorationPreflight,
} from "../clients/code-exploration-gate.ts";
import type { ExtensionActivation } from "./activation.ts";
import { ensureLSPConfigInitialized } from "./process-state.ts";
import { dbg, getStableSessionId } from "./shared.ts";

export function registerToolHooks(activation: ExtensionActivation): void {
  const {
    pi,
    runtime,
    cacheManager,
    codeExplorationGate,
    activationState,
    getLensFlag,
    getLensFlagSource,
    rememberOwnEventCtx,
    updateLspStatus,
    updateRuntimeIdentityFromCtx,
  } = activation;
  const gateWarnings = new Map<string, string>();
  const disposePreflight = registerCodeExplorationPreflight(pi.events, codeExplorationGate);
  const unpublishGate = publishCodeExplorationGateActive(codeExplorationGate);
  pi.on("session_start", () => {
    codeExplorationGate.reset();
    gateWarnings.clear();
  });
  pi.on("session_shutdown", () => {
    codeExplorationGate.reset();
    gateWarnings.clear();
    disposePreflight();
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
      // SAFETY: The asserted members mirror the installed Pi host event and extension APIs; optional members are guarded before invocation.
      event: event as Parameters<typeof handleToolCall>[0]["event"],
      // SAFETY: The asserted members mirror the installed Pi host event and extension APIs; optional members are guarded before invocation.
      ctx: ctx as Parameters<typeof handleToolCall>[0]["ctx"],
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

  // SAFETY: The asserted members mirror the installed Pi host event and extension APIs; optional members are guarded before invocation.
  (pi as any).on("tool_result", async (event: any, ctx: any) => {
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
      const { biomeClient, ruffClient, metricsClient, agentBehaviorClient } =
        await loadBootstrapClients();
      let outerResult: Awaited<ReturnType<typeof handleToolResult>> = undefined;
      const nestedContent: Array<{ type: string; text?: string }> = [];
      let nestedIsError = false;
      for (const [index, dispatchEvent] of dispatchEvents.entries()) {
        if (dispatchEvent.toolName === "edit" || dispatchEvent.toolName === "write") {
          logLatency({
            type: "phase",
            phase: "tool_result_received",
            filePath: dispatchEvent.input?.path ?? "<unknown>",
            durationMs: 0,
            metadata: {
              toolName: dispatchEvent.toolName,
              nestedCodeMode: index > 0,
            },
          });
        }
        const result = await handleToolResult({
          // SAFETY: The asserted members mirror the installed Pi host event and extension APIs; optional members are guarded before invocation.
          event: dispatchEvent as any,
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
          agentBehaviorRecord: (toolName, filePath) =>
            agentBehaviorClient.recordToolCall(toolName, filePath),
          // SAFETY: The asserted members mirror the installed Pi host event and extension APIs; optional members are guarded before invocation.
          formatBehaviorWarnings: (warnings) => agentBehaviorClient.formatWarnings(warnings as any),
          sessionId: getStableSessionId(ctx),
        });
        if (index === 0) {
          outerResult = result;
        } else if (result) {
          nestedContent.push(...result.content.slice(dispatchEvent.content.length));
          nestedIsError ||= result.isError === true;
        }
      }
      if (nestedContent.length === 0) return outerResult;
      return {
        content: [...(outerResult?.content ?? event.content), ...nestedContent],
        isError: outerResult?.isError === true || nestedIsError || undefined,
      };
    } finally {
      setAmbientAbortSignal(undefined);
    }
  });
  pi.on("tool_result", (event) => {
    const warning = gateWarnings.get(event.toolCallId);
    if (warning === undefined) return;
    gateWarnings.delete(event.toolCallId);
    return { content: [...event.content, { type: "text", text: warning }] };
  });
}
