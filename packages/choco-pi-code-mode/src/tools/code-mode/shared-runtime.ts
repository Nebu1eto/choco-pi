import type { AgentTool } from "@earendil-works/pi-agent-core";
import { memoizedImport } from "../../memoized-import.ts";
import { isFunctionValue, isObjectValue, isStringValue, type BoundaryValue } from "../boundary.ts";
import type { CodeModeHostClient } from "./host-client.ts";
import type {
  CodeModeToolDefinition,
  NotebookControlRequest,
  NotebookControlResult,
  RuntimeResponse,
  ToolExecutionContext,
} from "./types.ts";

const loadHostBinary = memoizedImport(() => import("./binary.ts"));
const loadHostClient = memoizedImport(() => import("./host-client.ts"));

export type CodeModeExecutionKind = "code" | "notebook";

export interface NotebookRuntimeOptions {
  maxHeapMiB: number;
  agentDir: string;
  profile?: string | undefined;
}

export interface CodeModeExecutionClient {
  execute(
    source: string,
    context: ToolExecutionContext,
    signal?: AbortSignal,
    tools?: CodeModeToolDefinition[],
  ): Promise<RuntimeResponse>;
  wait(
    cellId: string,
    yieldTimeMs: number,
    context: ToolExecutionContext,
    signal?: AbortSignal,
  ): Promise<RuntimeResponse>;
  terminate(
    cellId: string,
    context: ToolExecutionContext,
    signal?: AbortSignal,
  ): Promise<RuntimeResponse>;
  checkpoint?(): Promise<void>;
  controlNotebook?(
    request: NotebookControlRequest,
    context: ToolExecutionContext,
    signal?: AbortSignal,
  ): Promise<NotebookControlResult>;
  shutdown(): Promise<void>;
}

export interface CodeModeToolProvider {
  getTools(ctx?: BoundaryValue, registeredTools?: readonly AgentTool[]): CodeModeToolDefinition[];
  scopeTools?(tools: CodeModeToolDefinition[], ctx?: BoundaryValue): CodeModeToolDefinition[];
  documentationPath?: string | undefined;
  isActive?(ctx: BoundaryValue): boolean;
  providesRenderers?: boolean | undefined;
  richRendering?(): boolean;
  executionKind?(ctx: BoundaryValue): CodeModeExecutionKind;
  notebookOptions?(ctx: BoundaryValue): NotebookRuntimeOptions;
  consumeAsyncCall?(owner: string, toolCallId: string): boolean;
}

export class CodeModeProviderId {}

interface PromptToolsLock {
  owner: string | undefined;
  tools: CodeModeToolDefinition[];
}

export class SharedCodeModeRuntime {
  readonly providers = new Map<CodeModeProviderId, CodeModeToolProvider>();
  private clientPromise: Promise<CodeModeHostClient> | undefined;
  private clientStartupAbort: AbortController | undefined;
  private customPromptToolsSnapshot: CodeModeToolDefinition[] | undefined;
  private promptToolsLock: PromptToolsLock | undefined;
  private promptSectionSnapshot: string | undefined;
  private registeredToolsSnapshot: readonly AgentTool[] | undefined;

  addProvider(provider: CodeModeToolProvider): CodeModeProviderId {
    const id = new CodeModeProviderId();
    this.providers.set(id, provider);
    return id;
  }

  removeProvider(id: CodeModeProviderId): void {
    this.providers.delete(id);
  }

  activeProviders(ctx?: BoundaryValue): CodeModeToolProvider[] {
    return [...this.providers.values()].filter(
      (provider) => !provider.isActive || provider.isActive(ctx),
    );
  }

  collectTools(ctx?: BoundaryValue): CodeModeToolDefinition[] {
    const tools = this.collectProviderTools(ctx);
    return this.customPromptToolsSnapshot
      ? applyCustomPromptState(tools, this.customPromptToolsSnapshot)
      : tools;
  }

  refreshPromptTools(ctx?: BoundaryValue): CodeModeToolDefinition[] {
    const tools = this.collectProviderTools(ctx);
    this.customPromptToolsSnapshot = tools.filter(isCustomTool);
    this.promptToolsLock = { owner: readPromptOwner(ctx), tools };
    return [...tools];
  }

  resetPromptTools(ctx?: BoundaryValue): CodeModeToolDefinition[] {
    this.promptSectionSnapshot = undefined;
    this.promptToolsLock = undefined;
    const tools = this.collectProviderTools(ctx);
    this.customPromptToolsSnapshot = tools.filter(isCustomTool);
    return tools;
  }

  collectPromptTools(ctx?: BoundaryValue): CodeModeToolDefinition[] {
    const owner = readPromptOwner(ctx);
    const lock = this.promptToolsLock;
    if (lock && lock.owner === owner) return [...lock.tools];
    if (!this.customPromptToolsSnapshot) return this.refreshPromptTools(ctx);
    const liveProgrammaticTools = this.collectProviderTools(ctx).filter(
      (tool) => !isCustomTool(tool),
    );
    const tools = [...liveProgrammaticTools, ...this.customPromptToolsSnapshot];
    this.promptToolsLock = { owner, tools };
    return [...tools];
  }

  setPromptSection(section: string): void {
    this.promptSectionSnapshot = section;
  }

  getPromptSection(): string | undefined {
    return this.promptSectionSnapshot;
  }

  setRegisteredTools(tools: readonly AgentTool[] | undefined): void {
    this.registeredToolsSnapshot = tools ? [...tools] : undefined;
  }

  getRegisteredTools(): readonly AgentTool[] | undefined {
    return this.registeredToolsSnapshot;
  }

  scopeTools(tools: CodeModeToolDefinition[], ctx?: BoundaryValue): CodeModeToolDefinition[] {
    let scoped = tools;
    for (const provider of this.activeProviders(ctx)) {
      if (provider.scopeTools) scoped = provider.scopeTools(scoped, ctx);
    }
    return scoped;
  }

  collectRenderTools(): CodeModeToolDefinition[] {
    return collectUniqueTools(
      [...this.providers.values()].filter((provider) => provider.providesRenderers),
      undefined,
      this.registeredToolsSnapshot,
    );
  }

  useRichRendering(): boolean {
    return (
      [...this.providers.values()].find((provider) => provider.richRendering)?.richRendering?.() ??
      true
    );
  }

  consumeAsyncCall(owner: string, toolCallId: string): boolean {
    let found = false;
    for (const provider of this.providers.values())
      if (provider.consumeAsyncCall?.(owner, toolCallId) === true) found = true;
    return found;
  }

  executionKind(ctx?: BoundaryValue): CodeModeExecutionKind {
    const explicit = new Set(
      this.activeProviders(ctx)
        .map((provider) => provider.executionKind?.(ctx))
        .filter((kind): kind is CodeModeExecutionKind => Boolean(kind)),
    );
    if (explicit.size > 1) throw new Error("Conflicting code-mode execution runtimes are active");
    return explicit.values().next().value ?? "code";
  }

  async getClient(ctx?: BoundaryValue): Promise<CodeModeExecutionClient> {
    if (this.executionKind(ctx) === "notebook") {
      return Promise.reject(new Error("Notebook Mode is not included in choco-pi-codex"));
    }
    if (!this.clientPromise) {
      const startupAbort = new AbortController();
      const pending = Promise.all([loadHostBinary(), loadHostClient()]).then(
        ([{ ensureCodeModeHostBinary }, { CodeModeHostClient }]) =>
          ensureCodeModeHostBinary(startupAbort.signal).then(
            (binary) => new CodeModeHostClient({ binary, tools: [] }),
          ),
      );
      this.clientPromise = pending;
      this.clientStartupAbort = startupAbort;
      void pending.then(
        () => {
          if (this.clientPromise === pending) this.clientStartupAbort = undefined;
        },
        () => {
          if (this.clientPromise !== pending) return;
          this.clientPromise = undefined;
          this.clientStartupAbort = undefined;
        },
      );
    }
    return this.clientPromise;
  }

  prepare(ctx?: BoundaryValue): Promise<void> | undefined {
    if (this.activeProviders(ctx).length === 0) return undefined;
    return this.getClient(ctx).then(() => undefined);
  }

  async checkpointNotebook(): Promise<void> {}

  async shutdownHost(): Promise<void> {
    this.registeredToolsSnapshot = undefined;
    while (this.clientPromise) {
      const pending = this.clientPromise;
      this.clientPromise = undefined;
      this.clientStartupAbort?.abort();
      this.clientStartupAbort = undefined;
      try {
        await (await pending).shutdown();
      } catch {}
    }
  }

  private collectProviderTools(ctx?: BoundaryValue): CodeModeToolDefinition[] {
    return collectUniqueTools(this.activeProviders(ctx), ctx, this.registeredToolsSnapshot);
  }
}

function isCustomTool(tool: CodeModeToolDefinition): boolean {
  return "command" in tool;
}

function readPromptOwner(ctx?: BoundaryValue): string | undefined {
  if (!ctx || !isObjectValue(ctx) || !("sessionManager" in ctx)) return undefined;
  const manager = ctx.sessionManager;
  if (!manager || !isObjectValue(manager) || !("getSessionId" in manager)) return undefined;
  const getSessionId = manager.getSessionId;
  if (!isFunctionValue(getSessionId)) return undefined;
  const value: unknown = getSessionId.call(manager);
  return isStringValue(value) ? value : undefined;
}

function applyCustomPromptState(
  tools: CodeModeToolDefinition[],
  customPromptTools: CodeModeToolDefinition[],
): CodeModeToolDefinition[] {
  const customPromptState = new Map(
    customPromptTools.map((tool) => [tool.name, tool.deferLoading]),
  );
  return tools.map((tool) =>
    isCustomTool(tool)
      ? {
          ...tool,
          deferLoading: customPromptState.get(tool.name) ?? true,
        }
      : tool,
  );
}

function collectUniqueTools(
  providers: CodeModeToolProvider[],
  ctx?: BoundaryValue,
  registeredTools?: readonly AgentTool[],
): CodeModeToolDefinition[] {
  const tools = providers.flatMap((provider) => provider.getTools(ctx, registeredTools));
  const byName = new Map<string, CodeModeToolDefinition>();
  const unique: CodeModeToolDefinition[] = [];
  for (const tool of tools) {
    const previous = byName.get(tool.name);
    if (previous) {
      if (
        "sourcePath" in previous &&
        "sourcePath" in tool &&
        previous.sourcePath === tool.sourcePath
      )
        continue;
      throw new Error(`Duplicate code-mode tool: ${tool.name}`);
    }
    byName.set(tool.name, tool);
    unique.push(tool);
  }
  return unique;
}
