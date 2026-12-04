import type { BoundaryValue } from "../boundary.ts";
import {
  isFunctionValue,
  isObjectValue,
  isStringValue,
  isSymbolValue,
  stringifyJson,
} from "../boundary.ts";
import { parsePatchActions } from "../../patch/parser.ts";
import { formatPatchTarget } from "../apply-patch/rendering.ts";
import { type Component, Container, Spacer, Text, visibleWidth } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { previewText, renderTextAndImages } from "./render-content.ts";
import { authoredToolLabel, codeModeToolDisplayName } from "./tool-identity.ts";
import { describedTitle, displayDescription } from "./display-description.ts";
import type {
  CodeModeNestedRenderContext,
  CodeModeRenderContext,
  CodeModeRenderTheme,
  CodeModeToolDefinition,
  ProgrammaticCodeModeToolDefinition,
  RuntimeToolTrace,
} from "./types.ts";

export function renderTraceAndOutput(
  traces: RuntimeToolTrace[],
  droppedTraceCount: number,
  tools: CodeModeToolDefinition[],
  output: Component,
  hasOutput: boolean,
  options: { expanded: boolean; isPartial: boolean },
  theme: Theme,
  context: CodeModeRenderContext | undefined,
  emittedImages: Map<string, Set<string>>,
): Component {
  if (traces.length === 0 && droppedTraceCount === 0) return output;
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const container = new Container();
  if (droppedTraceCount > 0) {
    container.addChild(
      new Text(
        theme.fg(
          "muted",
          `… ${droppedTraceCount} earlier nested call${droppedTraceCount === 1 ? "" : "s"} omitted`,
        ),
        0,
        0,
      ),
    );
  }
  for (const [index, trace] of traces.entries()) {
    const rendered = renderTrace(
      trace,
      droppedTraceCount + index + 1,
      byName.get(trace.name),
      options,
      theme,
      context,
      emittedImages,
    );
    for (const component of rendered) container.addChild(component);
  }
  if (hasOutput) {
    container.addChild(new Spacer(1));
    container.addChild(output);
  }
  return container;
}

function renderTrace(
  trace: RuntimeToolTrace,
  order: number,
  tool: CodeModeToolDefinition | undefined,
  options: { expanded: boolean; isPartial: boolean },
  theme: Theme,
  context: CodeModeRenderContext | undefined,
  emittedImages: Map<string, Set<string>>,
): Component[] {
  const recordedLabel = isStringValue(trace.label)
    ? authoredToolLabel(trace.name, trace.label)
    : undefined;
  const label = recordedLabel ?? codeModeToolDisplayName(trace.name, tool?.label);
  const title = traceTitle(trace, label, theme);
  if (!options.expanded) {
    return [
      orderedTraceCall(renderCollapsedTraceCall(trace, title, theme, context), title, order, theme),
    ];
  }
  const renderedTrace = withoutEmittedImages(trace, emittedImages);
  const renderContext = {
    toolCallId: trace.id,
    cwd: context?.cwd,
    expanded: options.expanded,
    showImages: context?.showImages,
    isError: trace.status === "error",
    args: trace.input,
    invalidate: context?.invalidate,
  };
  const programmatic = isProgrammaticTool(tool) ? tool : undefined;
  const call = renderTraceCall(programmatic, trace, title, theme, renderContext);
  const components = [orderedTraceCall(call, title, order, theme)];
  const result = renderTraceResult(programmatic, renderedTrace, theme, renderContext, {
    expanded: options.expanded,
    isPartial: trace.status === "running",
  });
  if (result) components.push(result);
  if (trace.status === "error" && trace.error) {
    components.push(new Text(theme.fg("error", trace.error), 4, 0));
  }
  return components;
}

function renderTraceCall(
  programmatic: ProgrammaticCodeModeToolDefinition | undefined,
  trace: RuntimeToolTrace,
  title: string,
  theme: Theme,
  renderContext: CodeModeNestedRenderContext & { expanded: boolean },
): Component {
  try {
    if (programmatic?.renderCall) return programmatic.renderCall(trace.input, theme, renderContext);
  } catch {}
  return renderGenericTraceCall(trace, title, theme, renderContext.expanded);
}

function renderTraceResult(
  programmatic: ProgrammaticCodeModeToolDefinition | undefined,
  renderedTrace: RuntimeToolTrace,
  theme: Theme,
  renderContext: CodeModeNestedRenderContext,
  resultOptions: { expanded: boolean; isPartial: boolean },
): Component | undefined {
  if (!renderedTrace.result) return undefined;
  try {
    if (programmatic?.renderResult)
      return programmatic.renderResult(renderedTrace.result, resultOptions, theme, renderContext);
  } catch {}
  return renderGenericTraceResult(renderedTrace, theme, true);
}

function renderCollapsedTraceCall(
  trace: RuntimeToolTrace,
  title: string,
  theme: CodeModeRenderTheme,
  context: CodeModeRenderContext | undefined,
): Component {
  const description = shortExecDescription(trace);
  if (description) return describedTitle(title, description, (text) => theme.fg("muted", text));
  const summary = shortApplyPatchTarget(trace, context?.cwd ?? process.cwd());
  const detail = summary ? theme.fg("muted", ` · ${summary}`) : "";
  return new Text(`${title}${detail}`, 0, 0);
}

function shortExecDescription(trace: RuntimeToolTrace): string | undefined {
  if (trace.name !== "exec_command" || !isObjectValue(trace.input)) return undefined;
  const description = trace.input.description;
  return displayDescription(isStringValue(description) ? description : undefined);
}

function applyPatchInputText(input: BoundaryValue): string | undefined {
  if (isStringValue(input)) return input;
  return isObjectValue(input) && isStringValue(input.patch) ? input.patch : undefined;
}

function shortApplyPatchTarget(trace: RuntimeToolTrace, cwd: string): string | undefined {
  if (trace.name !== "apply_patch") return undefined;
  const patch = applyPatchInputText(trace.input);
  if (!patch) return undefined;
  try {
    const targets = parsePatchActions({ text: patch }).map((action) =>
      formatPatchTarget(action.path, action.movePath, cwd),
    );
    if (targets.length === 1) return targets[0];
    if (targets.length > 1) return `${targets.length} files`;
  } catch {
    return undefined;
  }
  return undefined;
}

const TRACE_STATUS_TEXT = {
  running: "running",
  done: "completed",
  error: "failed",
} satisfies Record<RuntimeToolTrace["status"], string>;

function traceTitle(trace: RuntimeToolTrace, label: string, theme: CodeModeRenderTheme): string {
  const status = theme.fg("muted", ` · ${TRACE_STATUS_TEXT[trace.status]}`);
  return `${theme.fg("dim", "•")} ${theme.fg("toolTitle", theme.bold(label))}${status}`;
}

function orderedTraceCall(
  component: Component,
  title: string,
  order: number,
  theme: CodeModeRenderTheme,
): Component {
  const label = `${order}.`;
  const prefix = `${theme.fg("muted", label)} `;
  const prefixWidth = visibleWidth(label) + 1;
  return {
    render(width: number): string[] {
      const lines = component.render(Math.max(1, width - prefixWidth));
      if (lines.length === 0) return [`${prefix}${title}`];
      const continuation = " ".repeat(prefixWidth);
      return lines.map((line, index) => `${index === 0 ? prefix : continuation}${line}`);
    },
    invalidate(): void {
      component.invalidate();
    },
  };
}

function withoutEmittedImages(
  trace: RuntimeToolTrace,
  emittedImages: Map<string, Set<string>>,
): RuntimeToolTrace {
  const normalized = normalizeTraceResult(trace);
  if (!normalized.result) return normalized;
  const content = normalized.result.content.filter(
    (item) => item.type !== "image" || !emittedImages.get(item.mimeType)?.has(item.data),
  );
  if (content.length === normalized.result.content.length) return normalized;
  return { ...normalized, result: { ...normalized.result, content } };
}

function normalizeTraceResult(trace: RuntimeToolTrace): RuntimeToolTrace {
  if (!trace.result) return trace;
  const rawContent: unknown = trace.result.content;
  if (Array.isArray(rawContent)) return trace;
  const content = isStringValue(rawContent) ? [{ type: "text" as const, text: rawContent }] : [];
  return { ...trace, result: { ...trace.result, content } };
}

function renderGenericTraceCall(
  trace: RuntimeToolTrace,
  title: string,
  theme: CodeModeRenderTheme,
  expanded: boolean,
): Text {
  let text = title;
  const input = traceInputText(trace.input, expanded);
  if (input) text += `\n${theme.fg("dim", "  └ ")}${theme.fg("accent", input)}`;
  return new Text(text, 0, 0);
}

function traceInputText(input: BoundaryValue, expanded: boolean): string {
  const command = isObjectValue(input) && isStringValue(input.cmd) ? input.cmd : undefined;
  const text = command ?? (isStringValue(input) ? input : safeRenderString(input));
  if (expanded) return text;
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length <= 100 ? compact : `${compact.slice(0, 97)}...`;
}

function renderGenericTraceResult(
  trace: RuntimeToolTrace,
  theme: CodeModeRenderTheme,
  full: boolean,
): Component {
  const result = trace.result;
  if (!result) return new Container();
  const text = result.content
    .filter((item): item is { type: "text"; text: string } => item.type === "text")
    .map((item) => item.text)
    .join("\n");
  const images = result.content.filter(
    (item): item is typeof item & { data: string; mimeType: string } =>
      item.type === "image" && isStringValue(item.data) && isStringValue(item.mimeType),
  );
  const renderedText = theme.fg("toolOutput", text);
  return renderTextAndImages(full ? renderedText : previewText(renderedText, theme), images, theme);
}

function isProgrammaticTool(
  tool: CodeModeToolDefinition | undefined,
): tool is ProgrammaticCodeModeToolDefinition {
  return Boolean(tool && "invoke" in tool);
}

function safeRenderString(value: BoundaryValue): string {
  try {
    const json = stringifyJson(value);
    if (json !== undefined) return json;
    return isFunctionValue(value) || isSymbolValue(value) ? String(value) : "";
  } catch {
    return "[unavailable input]";
  }
}
