import type { AgentTool } from "@earendil-works/pi-agent-core";
import { reinterpretHostValue } from "@choco-pi/shared/runtime-values";
import { isFunctionValue, isNumberValue, isObjectValue, isStringValue } from "../boundary.ts";
import type {
  ExtensionAPI,
  ExtensionToolContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import { hostParams } from "../../schema-bridge.ts";
import { getExperimentalToolSampling } from "../tool-sampling.ts";
import { computeHiddenDeclarations, reachesToolsFromSource } from "./codemode-catalog.ts";
import { DEFAULT_CODE_MODE_OUTPUT_TOKENS, MAX_CODE_MODE_OUTPUT_TOKENS } from "./host-protocol.ts";
import { MAX_CODE_MODE_WAIT_MS } from "../exec/shell.ts";
import { EXEC_DESCRIPTION, WAIT_DESCRIPTION } from "./custom-tool-prompt.ts";
import { createCodeModeRenderTracker } from "./render-tracker.ts";
import { renderExecCall, renderWaitCall } from "./call-rendering.ts";
import { renderTrackedCodeModeResult } from "./result-rendering.ts";
import { CODEMODE_STORE_ENTRY_TYPE, type CodemodeStoreEntryData } from "./session-store.ts";
import type { SharedCodeModeRuntime } from "./shared-runtime.ts";
import { readCodemodePromptOptions } from "./tool-events.ts";
import {
  formatRunningExecSessionGuidance,
  formatRuntimeResponseWithArtifacts,
} from "./tool-result.ts";
import type {
  CodeModeRenderContext,
  CodeModeRenderTheme,
  CodeModeToolDefinition,
  ToolExecutionContext,
} from "./types.ts";
import { CODE_MODE_EXEC_CONSTRAINED_SAMPLING } from "./exec-contract.ts";
import {
  catalogToolNames,
  collectBridgedToolsFromPi,
  type CollectBridgedToolsOptions,
  registeredToolNames,
  registeredToolRunner,
  type ToolCatalogEntry,
} from "./registered-tool-bridge.ts";
import { preflightCodeModeSource } from "./source-preflight.ts";
import {
  registerCodeModePreflightBroker,
  runCodeModeToolPreflight,
} from "./nested-tool-preflight.ts";

const DEFAULT_WAIT_MS = 10_000;
const MIN_ADAPTIVE_WAIT_MS = 5_000;
const MAX_ADAPTIVE_WAIT_MS = MAX_CODE_MODE_WAIT_MS;
type RenderTracker = ReturnType<typeof createCodeModeRenderTracker>;
interface WriteStdinResumeInput {
  session_id: number;
  yield_time_ms: number;
  max_output_tokens?: number | undefined;
}
const EXEC_PARAMETERS = hostParams(obj({ code: str() }, { open: true }));
const WAIT_PARAMETERS = hostParams(
  obj(
    {
      cell_id: str(),
      yield_time_ms: opt(
        int({
          minimum: 0,
          maximum: MAX_CODE_MODE_WAIT_MS,
          default: DEFAULT_WAIT_MS,
        }),
      ),
      max_tokens: opt(
        int({
          minimum: 1,
          maximum: MAX_CODE_MODE_OUTPUT_TOKENS,
          default: DEFAULT_CODE_MODE_OUTPUT_TOKENS,
        }),
      ),
      terminate: opt(bool()),
    },
    { open: true },
  ),
);

export function registerPublicCodeModeTools(
  pi: ExtensionAPI,
  runtime: SharedCodeModeRuntime,
): void {
  const tracker = createCodeModeRenderTracker();
  const waitAttempts = new Map<string, number>();
  const renderResult = createResultRenderer(runtime, tracker);
  const preflight = registerCodeModePreflightBroker(pi).run;
  let latestHasUI = true;
  const getHasUI = () => latestHasUI;
  const updateHasUI = (value: boolean) => {
    latestHasUI = value;
  };
  if ("on" in pi && isFunctionValue(pi.on)) {
    pi.on("before_agent_start", (_event, ctx) => {
      updateHasUI(Boolean(ctx.hasUI));
    });
    pi.on("session_start", (_event, ctx) => {
      updateHasUI(Boolean(ctx.hasUI));
    });
  }
  pi.registerTool(
    createExecTool(pi, runtime, tracker, renderResult, preflight, getHasUI, updateHasUI),
  );
  pi.registerTool(
    createWaitTool(pi, runtime, tracker, renderResult, waitAttempts, preflight, updateHasUI),
  );
}

function createExecTool(
  pi: ExtensionAPI,
  runtime: SharedCodeModeRuntime,
  tracker: RenderTracker,
  renderResult: ReturnType<typeof createResultRenderer>,
  preflight: NonNullable<ToolExecutionContext["preflight"]>,
  getHasUI: () => boolean,
  updateHasUI: (value: boolean) => void,
): ToolDefinition<typeof EXEC_PARAMETERS> {
  return {
    name: "exec",
    label: "Exec",
    description: EXEC_DESCRIPTION,
    promptSnippet: "Compose tools with JavaScript",
    parameters: EXEC_PARAMETERS,
    constrainedSampling: CODE_MODE_EXEC_CONSTRAINED_SAMPLING,
    reachesTools: (input) =>
      reachesToolsFromSource(isStringValue(input["code"]) ? input["code"] : ""),
    prepareLoadout: (loadout) => {
      if (Array.isArray(loadout.registered)) {
        runtime.setRegisteredTools(loadout.registered);
      }
      const hidden = computeHiddenDeclarations(loadout, readCodemodePromptOptions(pi).mode, {
        excludeEditWrite: true,
        hasUI: getHasUI(),
      });
      return hidden.length > 0 ? { hiddenDeclarations: hidden } : undefined;
    },
    async execute(id, params, signal, onUpdate, ctx) {
      updateHasUI(Boolean(ctx.hasUI));
      const owner = ctx.sessionManager.getSessionId();
      const cwd = ctx.cwd;
      const nativeAsync = runtime.consumeAsyncCall(owner, id);
      const executionKind = runtime.executionKind(ctx);
      const allTools = readAllTools(pi);
      const tools = runtime.scopeTools(
        enrichToolsWithLiveSession(
          runtime.collectTools(ctx),
          allTools,
          ctx,
          runtime.getRegisteredTools(),
        ),
        ctx,
      );
      preflightCodeModeSource(params.code, {
        mode: executionKind,
        availableToolNames: tools.map((tool) => tool.name),
        outsideToolNames: allTools
          ? catalogToolNames({ getAllTools: () => allTools })
          : registeredToolNames(registeredToolRunner(ctx)),
      });
      tracker.start(id);
      try {
        const client = await runtime.getClient(ctx);
        signal?.throwIfAborted();
        if (ctx.sessionManager.getSessionId() !== owner)
          throw new Error("Code Mode session changed before execution");
        const response = await client.execute(
          params.code,
          {
            cwd,
            toolCallId: id,
            extensionContext: ctx,
            allTools,
            commitStoreEntries: createStoreCommitter(pi, ctx, owner),
            preflight,
            onUpdate,
            defaultYieldTimeMs: nativeAsync ? 250 : undefined,
          },
          signal,
          tools,
        );
        tracker.finish(id, response.kind === "yielded" ? "yielded" : "done");
        return await formatRuntimeResponseWithArtifacts(response);
      } catch (error) {
        tracker.finish(id);
        throw error;
      }
    },
    renderCall: reinterpretHostValue<
      NonNullable<ToolDefinition<typeof EXEC_PARAMETERS>["renderCall"]>
    >((args: { code?: unknown }, theme: CodeModeRenderTheme, context: CodeModeRenderContext) =>
      renderExecCall(args, theme, context, tracker, () => runtime.collectRenderTools()),
    ),
    renderResult:
      reinterpretHostValue<NonNullable<ToolDefinition<typeof EXEC_PARAMETERS>["renderResult"]>>(
        renderResult,
      ),
  };
}

function createWaitTool(
  pi: ExtensionAPI,
  runtime: SharedCodeModeRuntime,
  tracker: RenderTracker,
  renderResult: ReturnType<typeof createResultRenderer>,
  waitAttempts: Map<string, number>,
  preflight: NonNullable<ToolExecutionContext["preflight"]>,
  updateHasUI: (value: boolean) => void,
): ToolDefinition<typeof WAIT_PARAMETERS> {
  const constrainedSampling = getExperimentalToolSampling("wait");
  const tool: ToolDefinition<typeof WAIT_PARAMETERS> = {
    name: "wait",
    label: "Wait",
    description: WAIT_DESCRIPTION,
    promptSnippet: "Resume or terminate an exec cell",
    parameters: WAIT_PARAMETERS,
    async execute(id, params, signal, onUpdate, ctx) {
      updateHasUI(Boolean(ctx.hasUI));
      const owner = readSessionId(ctx);
      tracker.start(id);
      try {
        const client = await runtime.getClient(ctx);
        const context = {
          cwd: ctx.cwd,
          toolCallId: id,
          extensionContext: ctx,
          allTools: readAllTools(pi),
          commitStoreEntries: createStoreCommitter(pi, ctx, owner),
          preflight,
          onUpdate,
        };
        const attempt = waitAttempts.get(params.cell_id) ?? 0;
        const response = params.terminate
          ? await client.terminate(params.cell_id, context, signal)
          : await client.wait(
              params.cell_id,
              adaptiveWaitMs(params.yield_time_ms ?? DEFAULT_WAIT_MS, attempt),
              context,
              signal,
            );
        const recovered =
          !params.terminate && response.missingCell === true
            ? await continueExecSessionFromMistakenWait(
                params.cell_id,
                params.yield_time_ms ?? DEFAULT_WAIT_MS,
                params.max_tokens,
                runtime,
                context,
                signal,
              )
            : undefined;
        if (recovered) {
          waitAttempts.delete(params.cell_id);
          tracker.finish(id, recovered.running ? "yielded" : "done");
          return recovered.result;
        }
        if (response.missingCell === true) {
          waitAttempts.delete(params.cell_id);
          tracker.finish(id, "done");
          return {
            content: [
              {
                type: "text",
                text: params.terminate
                  ? `Exec cell "${params.cell_id}" is already gone.`
                  : `Exec cell "${params.cell_id}" does not exist in this session. Exec cells do not survive a session restart and cannot be referenced across sessions. Re-run the script with exec instead of waiting.`,
              },
            ],
            details: {
              codeMode: true,
              cellId: params.cell_id,
              status: params.terminate ? "terminated" : "result",
            },
          };
        }
        if (response.kind === "yielded") waitAttempts.set(params.cell_id, attempt + 1);
        else waitAttempts.delete(params.cell_id);
        tracker.finish(id, response.kind === "yielded" ? "yielded" : "done");
        return await formatRuntimeResponseWithArtifacts(response, { maxTokens: params.max_tokens });
      } catch (error) {
        waitAttempts.delete(params.cell_id);
        tracker.finish(id);
        throw error;
      }
    },
    renderCall: reinterpretHostValue<
      NonNullable<ToolDefinition<typeof WAIT_PARAMETERS>["renderCall"]>
    >(
      (
        args: { cell_id?: unknown; terminate?: unknown },
        theme: CodeModeRenderTheme,
        context: CodeModeRenderContext,
      ) => renderWaitCall(args, theme, context, tracker),
    ),
    renderResult:
      reinterpretHostValue<NonNullable<ToolDefinition<typeof WAIT_PARAMETERS>["renderResult"]>>(
        renderResult,
      ),
  };
  if (constrainedSampling) tool.constrainedSampling = constrainedSampling;
  return tool;
}

async function continueExecSessionFromMistakenWait(
  cellId: string,
  yieldTimeMs: number,
  maxOutputTokens: number | undefined,
  runtime: SharedCodeModeRuntime,
  context: ToolExecutionContext,
  signal?: AbortSignal,
): Promise<
  | {
      running: boolean;
      result: {
        content: Array<{ type: "text"; text: string }>;
        details: unknown;
      };
    }
  | undefined
> {
  if (!/^\d+$/.test(cellId)) return undefined;
  const sessionId = Number(cellId);
  if (!Number.isSafeInteger(sessionId) || String(sessionId) !== cellId) return undefined;
  const writeStdin = runtime
    .collectTools(context.extensionContext)
    .find((tool) => tool.name === "write_stdin" && "invoke" in tool);
  if (!writeStdin || !("invoke" in writeStdin)) return undefined;
  const input: WriteStdinResumeInput = {
    session_id: sessionId,
    yield_time_ms: yieldTimeMs,
  };
  if (maxOutputTokens !== undefined) input.max_output_tokens = maxOutputTokens;
  const nestedSignal = signal ?? new AbortController().signal;
  await runCodeModeToolPreflight(writeStdin.name, input, context, nestedSignal);
  nestedSignal.throwIfAborted();
  let value: unknown;
  try {
    value = await writeStdin.invoke(input, context, nestedSignal);
  } catch (fallbackError) {
    const fallbackMessage =
      fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
    if (/unknown process id/i.test(fallbackMessage)) return undefined;
    throw fallbackError;
  }
  if (!value || !isObjectValue(value) || !("output" in value)) return undefined;
  const output = isStringValue(value.output) ? value.output : "";
  const exitCode =
    "exit_code" in value && isNumberValue(value.exit_code) ? value.exit_code : undefined;
  const running = "session_id" in value && isNumberValue(value.session_id);
  return {
    running,
    result: {
      content: [
        {
          type: "text",
          text: `Recovered wait cell_id ${cellId} as exec_command session_id ${sessionId} and continued it with write_stdin`,
        },
        ...(output ? [{ type: "text" as const, text: output }] : []),
        ...(exitCode === undefined
          ? []
          : [
              {
                type: "text" as const,
                text: `Process exited with code ${exitCode}`,
              },
            ]),
        ...(running
          ? [
              {
                type: "text" as const,
                text: formatRunningExecSessionGuidance(sessionId),
              },
            ]
          : []),
      ],
      details: value,
    },
  };
}

function adaptiveWaitMs(requestedMs: number, previousIncompleteWaits: number): number {
  const requested = Math.min(MAX_ADAPTIVE_WAIT_MS, requestedMs);
  const multiplier = 2 ** previousIncompleteWaits;
  const grown = requested * multiplier * 2;
  const adaptive = Math.min(
    MAX_ADAPTIVE_WAIT_MS,
    Math.max(MIN_ADAPTIVE_WAIT_MS * multiplier, grown),
  );
  return Math.max(requested, adaptive);
}

function createResultRenderer(runtime: SharedCodeModeRuntime, tracker: RenderTracker) {
  return (
    result: Parameters<typeof renderTrackedCodeModeResult>[0],
    options: Parameters<typeof renderTrackedCodeModeResult>[1],
    theme: CodeModeRenderTheme,
    context: CodeModeRenderContext,
  ) =>
    renderTrackedCodeModeResult(
      result,
      options,
      theme,
      context,
      tracker,
      runtime.collectRenderTools(),
    );
}

function readAllTools(pi: ExtensionAPI): readonly ToolCatalogEntry[] | undefined {
  return "getAllTools" in pi && isFunctionValue(pi.getAllTools) ? pi.getAllTools() : undefined;
}

function readSessionId(ctx: ExtensionToolContext): string | undefined {
  const manager = ctx.sessionManager;
  if (!manager || !isObjectValue(manager)) return undefined;
  const getSessionId = "getSessionId" in manager ? manager.getSessionId : undefined;
  if (!isFunctionValue(getSessionId)) return undefined;
  const value: unknown = getSessionId.call(manager);
  return isStringValue(value) ? value : undefined;
}

function createStoreCommitter(
  pi: ExtensionAPI,
  ctx: ExtensionToolContext,
  expectedOwner: string | undefined,
): ((delta: CodemodeStoreEntryData) => void) | undefined {
  if (!("appendEntry" in pi && isFunctionValue(pi.appendEntry))) return undefined;
  return (delta) => {
    if (expectedOwner !== undefined && readSessionId(ctx) !== expectedOwner) return;
    pi.appendEntry(CODEMODE_STORE_ENTRY_TYPE, delta);
  };
}

function enrichToolsWithLiveSession(
  baseTools: CodeModeToolDefinition[],
  allTools: readonly ToolCatalogEntry[] | undefined,
  ctx: ExtensionToolContext,
  registeredTools?: readonly AgentTool[],
): CodeModeToolDefinition[] {
  if (!allTools) return baseTools;
  const allByName = new Map(allTools.map((tool) => [tool.name, tool]));
  const result: CodeModeToolDefinition[] = [];
  const indexByName = new Map<string, number>();
  for (const tool of baseTools) {
    if (!("command" in tool) && tool.deferLoading) {
      const catalogEntry = allByName.get(tool.name);
      if (catalogEntry?.exposure === "hidden" || catalogEntry?.exposure === "model-only") {
        continue;
      }
    }
    indexByName.set(tool.name, result.length);
    result.push(tool);
  }
  const normalizedCatalog: ToolCatalogEntry[] = allTools.map((tool) => ({
    ...tool,
    description: isStringValue(tool.description) ? tool.description : "",
  }));
  const bridgeOptions: CollectBridgedToolsOptions = {
    hasUI: Boolean(ctx.hasUI),
    excludeEditWrite: true,
  };
  if (Array.isArray(ctx.tools)) bridgeOptions.callableTools = ctx.tools;
  if (registeredTools !== undefined) bridgeOptions.registeredTools = registeredTools;
  const liveBridged = collectBridgedToolsFromPi(
    { getAllTools: () => normalizedCatalog },
    bridgeOptions,
  );
  for (const bridged of liveBridged) {
    const existingIndex = indexByName.get(bridged.name);
    if (existingIndex === undefined) {
      indexByName.set(bridged.name, result.length);
      result.push(bridged);
      continue;
    }
    const existing = result[existingIndex]!;
    if (!("command" in existing) && existing.deferLoading) {
      result[existingIndex] = bridged;
    }
  }
  return result;
}
