import {
  isFunction,
  isRuntimeRecord,
  isRuntimeArray,
  isString,
  type RuntimeValue,
} from "../../lib/runtime-values.ts";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createPowerShellToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, truncateToWidth } from "@earendil-works/pi-tui";
import type { ReviewChatToolCall } from "../core/ask.ts";
import {
  COLLAPSED_TOOL_RENDER_WIDTH,
  terminalSafeText,
  terminalSafeValue,
} from "./review-view-format.ts";
import type { ReviewContext, ToolExecutionDefinition } from "./review-view-state.ts";

function withBuiltInRenderers(
  name: string,
  definition: ToolExecutionDefinition,
  cwd: string,
  cache: Map<string, ToolExecutionDefinition>,
): ToolExecutionDefinition {
  let builtIn = cache.get(name);
  if (!cache.has(name)) {
    try {
      switch (name) {
        case "read":
          builtIn = createReadToolDefinition(cwd);
          break;
        case "bash":
          builtIn = createBashToolDefinition(cwd);
          break;
        case "powershell":
          builtIn = createPowerShellToolDefinition(cwd);
          break;
        case "edit":
          builtIn = createEditToolDefinition(cwd);
          break;
        case "write":
          builtIn = createWriteToolDefinition(cwd);
          break;
        case "grep":
          builtIn = createGrepToolDefinition(cwd);
          break;
        case "find":
          builtIn = createFindToolDefinition(cwd);
          break;
        case "ls":
          builtIn = createLsToolDefinition(cwd);
          break;
        default:
          builtIn = undefined;
      }
    } catch {
      builtIn = undefined;
    }
    cache.set(name, builtIn);
  }

  if (!definition) return builtIn;
  if (!builtIn) return definition;
  return {
    ...definition,
    renderCall: definition.renderCall ?? builtIn.renderCall,
    renderResult: definition.renderResult ?? builtIn.renderResult,
  };
}

function isOptionalRenderer(value: RuntimeValue): boolean {
  return value === undefined || isFunction(value);
}

function isToolRendererSource(value: RuntimeValue): value is NonNullable<ToolExecutionDefinition> {
  return (
    isRuntimeRecord(value) &&
    isOptionalRenderer(value.renderShell) &&
    isOptionalRenderer(value.renderCall) &&
    isOptionalRenderer(value.renderResult)
  );
}

function registeredToolDefinition(ctx: ReviewContext, toolName: string): ToolExecutionDefinition {
  try {
    const candidate = ctx.chat?.toolDefinition(toolName);
    return isToolRendererSource(candidate) ? candidate : undefined;
  } catch {
    return undefined;
  }
}

export function renderToolEntry(
  ctx: ReviewContext,
  entry: ReviewChatToolCall,
  width: number,
): readonly string[] {
  let toolView = ctx.toolViews.get(entry.toolCallId);
  if (!toolView) {
    const definition = withBuiltInRenderers(
      entry.toolName,
      registeredToolDefinition(ctx, entry.toolName),
      ctx.options.reviewRoot,
      ctx.builtInToolDefinitions,
    );
    const component = new ToolExecutionComponent(
      entry.toolName,
      entry.toolCallId,
      terminalSafeValue(entry.args),
      undefined,
      definition,
      ctx.tui,
      ctx.options.reviewRoot,
    );
    component.setArgsComplete();
    component.markExecutionStarted();
    component.setExpanded(ctx.toolsExpanded);
    toolView = { component };
    ctx.toolViews.set(entry.toolCallId, toolView);
  }
  const result = entry.result;
  if (
    isRuntimeRecord(result) &&
    isRuntimeArray(result.content) &&
    (toolView.result !== entry.result || toolView.done !== entry.done)
  ) {
    toolView.component.updateResult(
      {
        content: result.content.flatMap((item: RuntimeValue) => {
          if (!isRuntimeRecord(item) || !isString(item.type)) return [];
          return [
            isString(item.text)
              ? { ...item, type: item.type, text: terminalSafeText(item.text) }
              : { ...item, type: item.type },
          ];
        }),
        details: terminalSafeValue(result.details),
        isError: entry.isError === true,
      },
      !entry.done,
    );
    toolView.result = entry.result;
    toolView.done = entry.done;
  }
  if (ctx.toolsExpanded) return toolView.component.render(width);
  const wide = toolView.component.render(Math.max(width, COLLAPSED_TOOL_RENDER_WIDTH));
  if (entry.isError === true) {
    return wide.map((line) => truncateToWidth(line, width, "…"));
  }
  const title = wide.find((line) => stripTerminalSequences(line).trim().length > 0);
  return title === undefined ? [] : [truncateToWidth(title, width, "…")];
}

export function toggleToolExpansion(ctx: ReviewContext): void {
  ctx.toolsExpanded = !ctx.toolsExpanded;
  for (const toolView of ctx.toolViews.values()) toolView.component.setExpanded(ctx.toolsExpanded);
  ctx.tui.requestRender();
}
