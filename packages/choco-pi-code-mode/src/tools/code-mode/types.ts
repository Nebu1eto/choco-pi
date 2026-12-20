import type { BoundaryRecord, BoundaryValue } from "../boundary.ts";
import type { Usage } from "@earendil-works/pi-ai";
import type {
  AgentToolResult,
  ExtensionToolContext,
  Theme,
  ToolExposure,
} from "@earendil-works/pi-coding-agent";
import type { ToolSearchNamespace } from "@choco-pi/shared/tool-search-index";
import type { Component } from "@earendil-works/pi-tui";
import type {
  CodeModeToolObserverRunner,
  CodeModeToolPreflightRunner,
} from "./nested-tool-preflight.ts";
import type { ToolCatalogEntry } from "./registered-tool-bridge.ts";
import type { CodemodeStoreEntryData } from "./session-store.ts";

export type CustomToolInputMode = "arg" | "stdin";

export interface CodeModeToolIdentity {
  name: string;
  namespace?: string | undefined;
}

export interface CodeModeToolMetadata {
  name: string;
  label?: string | undefined;
  toolName?: CodeModeToolIdentity | undefined;
  usage: string;
  summary?: string | undefined;
  description?: string | undefined;
  output?: string | undefined;
  deferLoading: boolean;
  yieldTimeMs?: number | undefined;
}

export interface CustomToolDefinition extends CodeModeToolMetadata {
  command: string;
  args: string[];
  input: CustomToolInputMode;
  sourcePath: string;
  disabledReason?: string | undefined;
}

export interface ProgrammaticCodeModeToolDefinition extends CodeModeToolMetadata {
  kind: "function" | "freeform";
  inputSchema?: unknown;
  exposure?: ToolExposure;
  namespace?: ToolSearchNamespace;
  promptGuidelines?: readonly string[];
  outputSchema?: BoundaryValue;
  invoke(
    input: BoundaryValue,
    context: ToolExecutionContext,
    signal: AbortSignal,
  ): Promise<BoundaryValue>;
  renderCall?(input: BoundaryValue, theme: Theme, context: CodeModeNestedRenderContext): Component;
  renderResult?(
    result: RuntimeToolResult,
    options: { expanded: boolean; isPartial: boolean },
    theme: Theme,
    context: CodeModeNestedRenderContext,
  ): Component;
}

export type CodeModeToolDefinition = CustomToolDefinition | ProgrammaticCodeModeToolDefinition;

export interface ToolExecutionContext {
  cwd: string;
  defaultYieldTimeMs?: number | undefined;
  toolCallId?: string | undefined;
  extensionContext?: ExtensionToolContext | undefined;
  allTools?: readonly ToolCatalogEntry[] | undefined;
  commitStoreEntries?: ((delta: CodemodeStoreEntryData) => void) | undefined;
  preflight?: CodeModeToolPreflightRunner | undefined;
  observe?: CodeModeToolObserverRunner | undefined;
  onUpdate?: ((result: AgentToolResult<unknown>) => void) | undefined;
  captureResult?: ((result: RuntimeToolResult) => void) | undefined;
  refreshTrace?: (() => void) | undefined;
}

export interface CodeModeRenderTheme {
  fg(role: string, text: string): string;
  bold(text: string): string;
}

export interface CodeModeNestedRenderContext {
  toolCallId?: string | undefined;
  cwd?: string | undefined;
  expanded?: boolean | undefined;
  showImages?: boolean | undefined;
  isError?: boolean | undefined;
  args?: unknown;
  invalidate?: (() => void) | undefined;
}

export interface CodeModeRenderContext extends CodeModeNestedRenderContext {
  executionStarted?: boolean | undefined;
  isPartial?: boolean | undefined;
}

export interface RuntimeToolResult {
  content: Array<
    { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
  >;
  details?: unknown;
}

export interface RuntimeToolTrace {
  id: string;
  name: string;
  label?: string | undefined;
  input: unknown;
  status: "running" | "done" | "error";
  result?: RuntimeToolResult | undefined;
  error?: string | undefined;
}

export interface RuntimeContentItem {
  type: "input_text" | "input_image";
  text?: string;
  image_url?: string;
  detail?: "auto" | "low" | "high" | "original" | null;
}

export interface NotebookMemoryUsage {
  heapUsedBytes: number;
  heapTotalBytes: number;
  rssBytes: number;
  externalBytes: number;
  heapLimitBytes: number;
}

export type NotebookControlRequest =
  | { action: "status"; query?: string | undefined }
  | { action: "list"; query?: string | undefined }
  | { action: "checkpoint" }
  | { action: "save"; name: string }
  | { action: "load"; name: string }
  | { action: "pin"; names: string[] }
  | { action: "unpin"; names: string[] }
  | { action: "release"; names: string[] }
  | { action: "prune"; query: string }
  | { action: "restart" }
  | { action: "diagnostics" }
  | { action: "reset" };

export interface NotebookControlResult {
  message: string;
  details: BoundaryRecord;
}

export type RuntimeResponse = (
  | { kind: "yielded"; cellId: string; contentItems: RuntimeContentItem[] }
  | { kind: "terminated"; cellId: string; contentItems: RuntimeContentItem[] }
  | {
      kind: "result";
      cellId: string;
      contentItems: RuntimeContentItem[];
      errorText?: string | undefined;
    }
) & {
  maxOutputTokens?: number | undefined;
  missingCell?: true | undefined;
  traces?: RuntimeToolTrace[] | undefined;
  runningExecSessionIds?: readonly number[] | undefined;
  droppedTraceCount?: number | undefined;
  notebookMemory?: NotebookMemoryUsage | undefined;
  usage?: Usage | undefined;
};
