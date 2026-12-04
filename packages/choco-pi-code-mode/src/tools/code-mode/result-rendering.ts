import type { BoundaryValue } from "../boundary.ts";
import { isObjectValue, isStringValue } from "../boundary.ts";
import { type Component, Container, Spacer, Text } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  expandHint,
  imagesByMimeType,
  renderTextAndImages,
  type RenderedToolContent,
} from "./render-content.ts";
import type { CodeModeRenderTracker } from "./render-tracker.ts";
import { formatNotebookMemory } from "./tool-result.ts";
import { renderTraceAndOutput } from "./trace-rendering.ts";
import type {
  CodeModeRenderContext,
  CodeModeRenderTheme,
  CodeModeToolDefinition,
  NotebookMemoryUsage,
  RuntimeToolTrace,
} from "./types.ts";

interface CodeModeResultDetails {
  cellId?: string | undefined;
  status?: "running" | "yielded" | "terminated" | "result" | undefined;
  notification?: boolean | undefined;
  traces?: RuntimeToolTrace[] | undefined;
  droppedTraceCount?: number | undefined;
  scriptError?: string | undefined;
  notebookMemory?: NotebookMemoryUsage | undefined;
}

export function renderTrackedCodeModeResult(
  result: { content: RenderedToolContent[]; details?: unknown },
  options: { expanded: boolean; isPartial: boolean },
  theme: Theme,
  context: CodeModeRenderContext | undefined,
  tracker: CodeModeRenderTracker,
  tools: CodeModeToolDefinition[] = [],
): Component {
  if (!options.isPartial && context?.toolCallId) {
    const details = asDetails(result.details);
    tracker.finish(context.toolCallId, details.status === "yielded" ? "yielded" : "done");
  }
  return renderCodeModeResult(result, options, theme, context, tools);
}

type RenderedImageContent = RenderedToolContent & { data: string; mimeType: string };

function visibleResultContent(
  content: RenderedToolContent[],
  details: CodeModeResultDetails,
  notebookMemoryText: string | undefined,
): RenderedToolContent[] {
  const afterSummary =
    details.notification || details.status === undefined ? content : content.slice(1);
  const first = afterSummary[0];
  const startsWithMemory =
    Boolean(notebookMemoryText) && first?.type === "text" && first.text === notebookMemoryText;
  return startsWithMemory ? afterSummary.slice(1) : afterSummary;
}

function isScriptErrorRenderedByTrace(details: CodeModeResultDetails): boolean {
  if (!details.scriptError) return false;
  return (
    details.traces?.some(
      (trace) => trace.status === "error" && trace.error === details.scriptError,
    ) ?? false
  );
}

function resultTone(
  context: CodeModeRenderContext | undefined,
  details: CodeModeResultDetails,
): "error" | "accent" | "toolOutput" {
  if (context?.isError) return "error";
  return details.status === "yielded" ? "accent" : "toolOutput";
}

function isRenderedImage(item: RenderedToolContent): item is RenderedImageContent {
  return item.type === "image" && isStringValue(item.data) && isStringValue(item.mimeType);
}

function renderResultOutput(
  renderedText: string,
  outputText: string,
  imageCount: number,
  expanded: boolean,
  theme: Theme,
) {
  if (expanded)
    return { output: renderTextAndImages(renderedText, [], theme), hideCollapsedOutput: false };
  const hideCollapsedOutput = Boolean(renderedText || imageCount > 0);
  const output = hideCollapsedOutput
    ? renderHiddenOutputSummary(outputText, imageCount, theme)
    : new Container();
  return { output, hideCollapsedOutput };
}

function notebookMemoryTone(memory: NotebookMemoryUsage): "error" | "accent" | "muted" {
  const ratio = memory.heapLimitBytes > 0 ? memory.heapUsedBytes / memory.heapLimitBytes : 0;
  if (ratio >= 0.9) return "error";
  return ratio >= 0.8 ? "accent" : "muted";
}

function withNotebookMemory(
  body: Component,
  memory: NotebookMemoryUsage,
  memoryText: string,
  showBody: boolean,
  theme: Theme,
): Component {
  const container = new Container();
  container.addChild(new Text(theme.fg(notebookMemoryTone(memory), memoryText), 0, 0));
  if (showBody) {
    container.addChild(new Spacer(1));
    container.addChild(body);
  }
  return container;
}

function hasResultBody(
  details: CodeModeResultDetails,
  renderedText: string,
  imageCount: number,
): boolean {
  if (details.traces?.length || details.droppedTraceCount) return true;
  return Boolean(renderedText) || imageCount > 0;
}

function renderCodeModeResult(
  result: { content: RenderedToolContent[]; details?: unknown },
  options: { expanded: boolean; isPartial: boolean },
  theme: Theme,
  context: CodeModeRenderContext | undefined,
  tools: CodeModeToolDefinition[],
): Component {
  const details = asDetails(result.details);
  const notebookMemoryText = details.notebookMemory
    ? formatNotebookMemory(details.notebookMemory)
    : undefined;
  const renderedContent = visibleResultContent(result.content, details, notebookMemoryText);
  const text = renderedContent
    .filter((item) => item.type === "text" && isStringValue(item.text))
    .map((item) => item.text)
    .join("\n");
  const status = isScriptErrorRenderedByTrace(details) ? "" : statusText(details);
  const outputText = [text, status].filter(Boolean).join("\n");
  const renderedText = outputText ? theme.fg(resultTone(context, details), outputText) : "";
  const images = renderedContent.filter(isRenderedImage);
  const { output, hideCollapsedOutput } = renderResultOutput(
    renderedText,
    outputText,
    images.length,
    options.expanded,
    theme,
  );
  const body = renderTraceAndOutput(
    details.traces ?? [],
    details.droppedTraceCount ?? 0,
    tools,
    output,
    hideCollapsedOutput || (options.expanded && Boolean(renderedText)),
    options,
    theme,
    context,
    imagesByMimeType(images),
  );
  if (!details.notebookMemory || !notebookMemoryText) return body;
  const showBody = hasResultBody(details, renderedText, images.length);
  return withNotebookMemory(body, details.notebookMemory, notebookMemoryText, showBody, theme);
}

function renderHiddenOutputSummary(
  text: string,
  imageCount: number,
  theme: CodeModeRenderTheme,
): Text {
  const lineCount = text ? text.trimEnd().split("\n").length : 0;
  const parts: string[] = [];
  if (lineCount > 0) parts.push(`${lineCount} output line${lineCount === 1 ? "" : "s"}`);
  if (imageCount > 0) parts.push(`${imageCount} image${imageCount === 1 ? "" : "s"}`);
  const summary = parts.join(" · ");
  return new Text(
    `${theme.fg("muted", "  └ ")}${theme.fg("toolOutput", theme.bold(summary))}${theme.fg("muted", ` · ${expandHint()}`)}`,
    0,
    0,
  );
}

function asDetails(value: BoundaryValue): CodeModeResultDetails {
  // SAFETY: Registered code-mode tools are the sole producers of these details and construct CodeModeResultDetails; the object check rejects absent foreign details.
  return value && isObjectValue(value) ? value : {};
}

function statusText(details: CodeModeResultDetails): string {
  if (details.scriptError) return `Script error: ${details.scriptError}`;
  if (details.status === "yielded" && details.cellId)
    return `Cell #${details.cellId} still running`;
  if (details.status === "terminated")
    return details.cellId ? `Cell #${details.cellId} terminated` : "Cell terminated";
  return "";
}
