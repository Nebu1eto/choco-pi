import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
  isFunctionValue,
  isNumberValue,
  isObjectValue,
  isStringValue,
  type BoundaryRecord,
} from "../boundary.ts";
import type {
  ExtensionAPI,
  ExtensionToolContext,
  Theme,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import { hostParams } from "../../schema-bridge.ts";
import { getExperimentalToolSampling } from "../tool-sampling.ts";
import { computeHiddenDeclarations, reachesToolsFromSource } from "./codemode-catalog.ts";
import { execDirectCallError } from "./direct-call-error.ts";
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

interface PublicToolServices {
  readonly pi: ExtensionAPI;
  readonly runtime: SharedCodeModeRuntime;
  readonly tracker: RenderTracker;
  readonly renderResult: ReturnType<typeof createResultRenderer>;
  readonly preflight: NonNullable<ToolExecutionContext["preflight"]>;
  readonly observe: NonNullable<ToolExecutionContext["observe"]>;
  readonly waitAttempts: Map<string, number>;
  readonly getHasUI: () => boolean;
  readonly updateHasUI: (value: boolean) => void;
}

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
  let latestHasUI = true;
  const broker = registerCodeModePreflightBroker(pi);
  const services: PublicToolServices = {
    pi,
    runtime,
    tracker,
    renderResult: createResultRenderer(runtime, tracker),
    preflight: broker.run,
    observe: broker.observe,
    waitAttempts: new Map(),
    getHasUI: () => latestHasUI,
    updateHasUI: (value) => {
      latestHasUI = value;
    },
  };
  if ("on" in pi && pi.on instanceof Function) {
    pi.on("before_agent_start", (_event, ctx) => {
      services.updateHasUI(ctx.hasUI);
    });
    pi.on("session_start", (_event, ctx) => {
      services.updateHasUI(ctx.hasUI);
    });
  }
  pi.registerTool(createExecTool(services));
  pi.registerTool(createWaitTool(services));
}

function resolveExecTools(
  pi: ExtensionAPI,
  runtime: SharedCodeModeRuntime,
  ctx: ExtensionToolContext,
  code: string,
) {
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
  preflightCodeModeSource(code, {
    mode: executionKind,
    availableToolNames: tools.map((tool) => tool.name),
    outsideToolNames: allTools
      ? catalogToolNames({ getAllTools: () => allTools })
      : registeredToolNames(registeredToolRunner(ctx)),
  });
  return { allTools, tools };
}

function createExecTool(services: PublicToolServices): ToolDefinition<typeof EXEC_PARAMETERS> {
  const { pi, runtime, tracker, renderResult, preflight, observe, getHasUI, updateHasUI } =
    services;
  return {
    name: "exec",
    label: "Exec",
    description: EXEC_DESCRIPTION,
    promptSnippet: "Compose tools with JavaScript",
    parameters: EXEC_PARAMETERS,
    constrainedSampling: CODE_MODE_EXEC_CONSTRAINED_SAMPLING,
    reachesTools: (input) => reachesToolsFromSource(isStringValue(input.code) ? input.code : ""),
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
    directCallError: (toolName, loadout) =>
      execDirectCallError(toolName, loadout, {
        hasUI: getHasUI(),
        cellTools: () => runtime.scopeTools(runtime.collectRenderTools()),
      }),
    async execute(id, params, signal, onUpdate, ctx) {
      updateHasUI(ctx.hasUI);
      const owner = ctx.sessionManager.getSessionId();
      const cwd = ctx.cwd;
      const nativeAsync = runtime.consumeAsyncCall(owner, id);
      const { allTools, tools } = resolveExecTools(pi, runtime, ctx, params.code);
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
            observe,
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
    renderCall: (
      args: { code?: unknown },
      theme: CodeModeRenderTheme,
      context: CodeModeRenderContext,
    ) => renderExecCall(args, theme, context, tracker, () => runtime.collectRenderTools()),
    renderResult,
  };
}

type WaitParams = Parameters<ToolDefinition<typeof WAIT_PARAMETERS>["execute"]>[1];
type CodeModeClient = Awaited<ReturnType<SharedCodeModeRuntime["getClient"]>>;

interface WaitInvocation {
  readonly params: WaitParams;
  readonly context: ToolExecutionContext;
  readonly signal: AbortSignal | undefined;
}

function requestWaitResponse(client: CodeModeClient, invocation: WaitInvocation, attempt: number) {
  const { params, context, signal } = invocation;
  if (params.terminate) return client.terminate(params.cell_id, context, signal);
  const waitMs = adaptiveWaitMs(params.yield_time_ms ?? DEFAULT_WAIT_MS, attempt);
  return client.wait(params.cell_id, waitMs, context, signal);
}

function recoverMistakenWait(
  invocation: WaitInvocation,
  missingCell: boolean,
  runtime: SharedCodeModeRuntime,
) {
  const { params } = invocation;
  if (params.terminate || !missingCell) return Promise.resolve(undefined);
  return continueExecSessionFromMistakenWait(invocation, runtime);
}

function missingCellText(cellId: string, terminate: boolean | undefined): string {
  if (terminate) return `Exec cell "${cellId}" is already gone.`;
  return `Exec cell "${cellId}" does not exist in this session. Exec cells do not survive a session restart and cannot be referenced across sessions. Re-run the script with exec instead of waiting.`;
}

function createWaitTool(services: PublicToolServices): ToolDefinition<typeof WAIT_PARAMETERS> {
  const { pi, runtime, tracker, renderResult, waitAttempts, preflight, observe, updateHasUI } =
    services;
  const constrainedSampling = getExperimentalToolSampling("wait");
  const tool: ToolDefinition<typeof WAIT_PARAMETERS> = {
    name: "wait",
    label: "Wait",
    description: WAIT_DESCRIPTION,
    promptSnippet: "Resume or terminate an exec cell",
    parameters: WAIT_PARAMETERS,
    async execute(id, params, signal, onUpdate, ctx) {
      updateHasUI(ctx.hasUI);
      const owner = readSessionId(ctx);
      tracker.start(id);
      try {
        const client = await runtime.getClient(ctx);
        const context: ToolExecutionContext = {
          cwd: ctx.cwd,
          toolCallId: id,
          extensionContext: ctx,
          allTools: readAllTools(pi),
          commitStoreEntries: createStoreCommitter(pi, ctx, owner),
          preflight,
          observe,
          onUpdate,
        };
        const attempt = waitAttempts.get(params.cell_id) ?? 0;
        const invocation: WaitInvocation = { params, context, signal };
        const response = await requestWaitResponse(client, invocation, attempt);
        const recovered = await recoverMistakenWait(
          invocation,
          response.missingCell === true,
          runtime,
        );
        if (recovered) {
          waitAttempts.delete(params.cell_id);
          tracker.finish(id, recovered.running ? "yielded" : "done");
          return recovered.result;
        }
        if (response.missingCell === true) {
          waitAttempts.delete(params.cell_id);
          tracker.finish(id, "done");
          return {
            content: [{ type: "text", text: missingCellText(params.cell_id, params.terminate) }],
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
    renderCall: (
      args: { cell_id?: unknown; terminate?: unknown },
      theme: CodeModeRenderTheme,
      context: CodeModeRenderContext,
    ) => renderWaitCall(args, theme, context, tracker),
    renderResult,
  };
  if (constrainedSampling) tool.constrainedSampling = constrainedSampling;
  return tool;
}

interface RecoveredWait {
  running: boolean;
  result: {
    content: Array<{ type: "text"; text: string }>;
    details: unknown;
  };
}

function sessionIdFromCellId(cellId: string): number | undefined {
  if (!/^\d+$/.test(cellId)) return undefined;
  const sessionId = Number(cellId);
  if (!Number.isSafeInteger(sessionId) || String(sessionId) !== cellId) return undefined;
  return sessionId;
}

async function continueExecSessionFromMistakenWait(
  invocation: WaitInvocation,
  runtime: SharedCodeModeRuntime,
): Promise<RecoveredWait | undefined> {
  const { params, context, signal } = invocation;
  const cellId = params.cell_id;
  const sessionId = sessionIdFromCellId(cellId);
  if (sessionId === undefined) return undefined;
  const writeStdin = runtime
    .collectTools(context.extensionContext)
    .find((tool) => tool.name === "write_stdin" && "invoke" in tool);
  if (!writeStdin || !("invoke" in writeStdin)) return undefined;
  const input: WriteStdinResumeInput = {
    session_id: sessionId,
    yield_time_ms: params.yield_time_ms ?? DEFAULT_WAIT_MS,
  };
  if (params.max_tokens !== undefined) input.max_output_tokens = params.max_tokens;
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
  return recoveredWaitResult(cellId, sessionId, value);
}

function recoveredWaitResult(
  cellId: string,
  sessionId: number,
  value: BoundaryRecord,
): RecoveredWait {
  const output = isStringValue(value.output) ? value.output : "";
  const exitCode =
    "exit_code" in value && isNumberValue(value.exit_code) ? value.exit_code : undefined;
  const running = "session_id" in value && isNumberValue(value.session_id);
  const content: RecoveredWait["result"]["content"] = [
    {
      type: "text",
      text: `Recovered wait cell_id ${cellId} as exec_command session_id ${sessionId} and continued it with write_stdin`,
    },
  ];
  if (output) content.push({ type: "text", text: output });
  if (exitCode !== undefined) {
    content.push({ type: "text", text: `Process exited with code ${exitCode}` });
  }
  if (running) {
    content.push({ type: "text", text: formatRunningExecSessionGuidance(sessionId) });
  }
  return { running, result: { content, details: value } };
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
    theme: Theme,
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
  return "getAllTools" in pi && pi.getAllTools instanceof Function ? pi.getAllTools() : undefined;
}

function readSessionId(ctx: ExtensionToolContext): string | undefined {
  const manager = ctx.sessionManager;
  if (!isObjectValue(manager)) return undefined;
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
  if (!("appendEntry" in pi && pi.appendEntry instanceof Function)) return undefined;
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
    hasUI: ctx.hasUI,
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
