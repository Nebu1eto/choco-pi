import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BoundaryValue } from "../boundary.ts";
import type { Usage } from "@earendil-works/pi-ai";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { isNumberValue, isObjectValue, isStringValue } from "../boundary.ts";
import { DEFAULT_CODE_MODE_OUTPUT_TOKENS, MAX_CODE_MODE_OUTPUT_TOKENS } from "./host-protocol.ts";
import type {
  NotebookMemoryUsage,
  RuntimeContentItem,
  RuntimeResponse,
  RuntimeToolTrace,
} from "./types.ts";

/** Structured details returned by Code Mode tool executions. */
export interface CodeModeToolDetails {
  codeMode: true;
  cellId: string;
  status: RuntimeResponse["kind"];
  traces?: RuntimeToolTrace[] | undefined;
  droppedTraceCount?: number | undefined;
  notebookMemory?: NotebookMemoryUsage | undefined;
  scriptError?: string | undefined;
  fullOutputPath?: string | undefined;
}

/** Options for formatting a Code Mode runtime response with persisted artifacts. */
export interface FormatRuntimeResponseArtifactsOptions {
  readonly artifactDir?: string | undefined;
  readonly maxTokens?: number | undefined;
}

const MAX_OUTPUT_IMAGE_COUNT = 4;

type CodeModeContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

type OrderedContentItem =
  | { readonly kind: "text"; readonly text: string }
  | {
      readonly kind: "image";
      readonly image: { type: "image"; data: string; mimeType: string };
      readonly imageIndex: number;
    };

interface TruncatedTextResult {
  readonly truncated: boolean;
  readonly blocks: CodeModeContentBlock[];
  readonly fullOutputPath?: string | undefined;
}

interface CodeModeToolResult {
  content: CodeModeContentBlock[];
  details: CodeModeToolDetails;
  usage?: Usage;
}
const MAX_OUTPUT_IMAGE_CHARS = 16 * 1024 * 1024;
const CHARS_PER_TOKEN = 4;

function imageExtensionForMimeType(mimeType: string): string {
  switch (mimeType) {
    case "image/png":
      return ".png";
    case "image/jpeg":
      return ".jpg";
    case "image/gif":
      return ".gif";
    case "image/webp":
      return ".webp";
    case "image/svg+xml":
      return ".svg";
    default:
      return ".bin";
  }
}

export function toCodeModeToolResult(response: RuntimeResponse, maxTokens?: number) {
  const scriptError = response.kind === "result" ? response.errorText : undefined;
  const status = scriptError
    ? `Script error: ${scriptError}`
    : response.kind === "yielded"
      ? `Still running (exec cell "${response.cellId}"). Use wait once near expected completion; avoid short polling`
      : response.kind === "terminated"
        ? "Script terminated"
        : "Script completed";
  let imageChars = 0;
  let imageCount = 0;
  let omittedImages = 0;
  const output = response.contentItems
    .map((item) => {
      const content = toPiContent(item);
      if (content?.type !== "image") return content;
      if (
        imageCount >= MAX_OUTPUT_IMAGE_COUNT ||
        imageChars + content.data.length > MAX_OUTPUT_IMAGE_CHARS
      ) {
        omittedImages += 1;
        return undefined;
      }
      imageCount += 1;
      imageChars += content.data.length;
      return content;
    })
    .filter((item): item is NonNullable<typeof item> => Boolean(item));
  output.unshift(
    ...runningExecSessionGuidance(response.traces ?? []).map((text) => ({
      type: "text" as const,
      text,
    })),
  );
  if (response.notebookMemory) {
    output.unshift({ type: "text", text: formatNotebookMemory(response.notebookMemory) });
  }
  if (omittedImages > 0)
    output.push({
      type: "text",
      text: `[${omittedImages} code-mode image${omittedImages === 1 ? "" : "s"} omitted]`,
    });
  const outputTokens = Math.min(
    MAX_CODE_MODE_OUTPUT_TOKENS,
    Math.max(1, maxTokens ?? response.maxOutputTokens ?? DEFAULT_CODE_MODE_OUTPUT_TOKENS),
  );
  const details: CodeModeToolDetails = {
    codeMode: true,
    cellId: response.cellId,
    status: response.kind,
  };
  if (response.traces) details.traces = response.traces;
  if (response.droppedTraceCount) details.droppedTraceCount = response.droppedTraceCount;
  if (response.notebookMemory) details.notebookMemory = response.notebookMemory;
  if (scriptError) details.scriptError = scriptError;
  const result: CodeModeToolResult = {
    content: [
      { type: "text" as const, text: status },
      ...truncateTextContent(output, outputTokens * 4),
    ],
    details,
  };
  if (response.usage) result.usage = response.usage;
  return result;
}

/**
 * Formats a Code Mode runtime response, asynchronously saving every emitted image to disk
 * and spilling over-budget text to a temp file while preserving head and tail excerpts.
 */
export async function formatRuntimeResponseWithArtifacts(
  response: RuntimeResponse,
  options?: FormatRuntimeResponseArtifactsOptions,
): Promise<AgentToolResult<CodeModeToolDetails>> {
  const scriptError = response.kind === "result" ? response.errorText : undefined;
  const status = formatStatusHeader(response, scriptError);
  const baseDir = options?.artifactDir || process.env["PI_SCRATCH_DIR"] || tmpdir();
  const ordered: OrderedContentItem[] = [];
  const textSegments: string[] = [];
  if (response.notebookMemory) {
    const memoryText = formatNotebookMemory(response.notebookMemory);
    ordered.push({ kind: "text", text: memoryText });
    textSegments.push(memoryText);
  }
  for (const guidance of runningExecSessionGuidance(response.traces ?? [])) {
    ordered.push({ kind: "text", text: guidance });
    textSegments.push(guidance);
  }
  const images: Array<{ type: "image"; data: string; mimeType: string }> = [];
  for (const item of response.contentItems) {
    const content = toPiContent(item);
    if (!content) continue;
    if (content.type === "text") {
      ordered.push({ kind: "text", text: content.text });
      textSegments.push(content.text);
    } else {
      const imageIndex = images.length;
      images.push(content);
      ordered.push({ kind: "image", image: content, imageIndex });
    }
  }
  const outputTokens = Math.min(
    MAX_CODE_MODE_OUTPUT_TOKENS,
    Math.max(1, options?.maxTokens ?? response.maxOutputTokens ?? DEFAULT_CODE_MODE_OUTPUT_TOKENS),
  );
  const [truncated, imageNotes] = await Promise.all([
    truncateTextWithSpill(
      textSegments,
      outputTokens * CHARS_PER_TOKEN,
      join(baseDir, "choco-pi-codemode-output"),
    ),
    saveImageNotes(images, join(baseDir, "choco-pi-codemode-images")),
  ]);
  const bodyBlocks: CodeModeContentBlock[] = [];
  let imageChars = 0;
  let imageCount = 0;
  let omittedImages = 0;
  let emittedTruncatedText = false;
  for (const entry of ordered) {
    if (entry.kind === "text") {
      if (!truncated.truncated) {
        bodyBlocks.push({ type: "text", text: entry.text });
      } else if (!emittedTruncatedText) {
        bodyBlocks.push(...truncated.blocks);
        emittedTruncatedText = true;
      }
      continue;
    }
    const note = imageNotes[entry.imageIndex];
    if (note) bodyBlocks.push({ type: "text", text: note });
    if (
      imageCount < MAX_OUTPUT_IMAGE_COUNT &&
      imageChars + entry.image.data.length <= MAX_OUTPUT_IMAGE_CHARS
    ) {
      imageCount += 1;
      imageChars += entry.image.data.length;
      bodyBlocks.push(entry.image);
    } else {
      omittedImages += 1;
    }
  }
  if (omittedImages > 0) {
    bodyBlocks.push({
      type: "text",
      text: `[${omittedImages} code-mode image${omittedImages === 1 ? "" : "s"} omitted]`,
    });
  }
  const details: CodeModeToolDetails = {
    codeMode: true,
    cellId: response.cellId,
    status: response.kind,
  };
  if (response.traces) details.traces = response.traces;
  if (response.droppedTraceCount) details.droppedTraceCount = response.droppedTraceCount;
  if (response.notebookMemory) details.notebookMemory = response.notebookMemory;
  if (scriptError) details.scriptError = scriptError;
  if (truncated.fullOutputPath) details.fullOutputPath = truncated.fullOutputPath;
  const content: CodeModeContentBlock[] = [{ type: "text", text: status }, ...bodyBlocks];
  const result: AgentToolResult<CodeModeToolDetails> = { content, details };
  if (response.usage) result.usage = response.usage;
  return result;
}

function formatStatusHeader(response: RuntimeResponse, scriptError?: string): string {
  if (scriptError) return `Script error: ${scriptError}`;
  if (response.kind === "yielded") {
    return `Still running (exec cell "${response.cellId}"). Use wait once near expected completion; avoid short polling`;
  }
  if (response.kind === "terminated") return "Script terminated";
  return "Script completed";
}

function sliceHead(value: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (value.length <= maxChars) return value;
  const code = value.charCodeAt(maxChars - 1);
  const end = code >= 0xd800 && code <= 0xdbff ? maxChars - 1 : maxChars;
  return value.slice(0, end);
}

function sliceTail(value: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (value.length <= maxChars) return value;
  const rawStart = value.length - maxChars;
  const code = value.charCodeAt(rawStart);
  const start = code >= 0xdc00 && code <= 0xdfff ? rawStart + 1 : rawStart;
  return value.slice(start);
}

async function truncateTextWithSpill(
  segments: readonly string[],
  maxChars: number,
  outputDir: string,
): Promise<TruncatedTextResult> {
  if (segments.length === 0) return { truncated: false, blocks: [] };
  const combined = segments.join("\n");
  if (combined.length <= maxChars) {
    return { truncated: false, blocks: segments.map((text) => ({ type: "text", text })) };
  }
  const headChars = Math.floor(maxChars / 2);
  const tailChars = maxChars - headChars;
  const head = sliceHead(combined, headChars);
  const tail = sliceTail(combined, tailChars);
  const removedChars = Math.max(0, combined.length - head.length - tail.length);
  const originalTokens = Math.ceil(combined.length / CHARS_PER_TOKEN);
  const removedTokens = Math.ceil(removedChars / CHARS_PER_TOKEN);
  const lineCount = combined.split("\n").length;
  let text =
    `Warning: truncated output (original token count: ${originalTokens})\n` +
    `Total output lines: ${lineCount}\n\n` +
    `${head}\n…${removedTokens} tokens truncated…\n${tail}`;
  let fullOutputPath: string | undefined;
  try {
    await mkdir(outputDir, { recursive: true });
    const filePath = join(outputDir, `codemode-output-${Date.now()}-${randomUUID()}.txt`);
    await writeFile(filePath, combined, "utf8");
    fullOutputPath = filePath;
    text += `\n\n[Full output: ${filePath} (read with offset/limit)]`;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    text += `\n\n[Could not save the full output: ${message}]`;
  }
  const blocks: CodeModeContentBlock[] = [{ type: "text", text }];
  return fullOutputPath ? { truncated: true, blocks, fullOutputPath } : { truncated: true, blocks };
}

async function saveImageNotes(
  images: ReadonlyArray<{ type: "image"; data: string; mimeType: string }>,
  imagesDir: string,
): Promise<string[]> {
  if (images.length === 0) return [];
  const savedNotes = new Map<string, Promise<string>>();
  const dirReady = mkdir(imagesDir, { recursive: true });
  const saveOne = async (image: { data: string; mimeType: string }): Promise<string> => {
    const bytes = Buffer.from(image.data, "base64");
    const extension = imageExtensionForMimeType(image.mimeType);
    try {
      await dirReady;
      const filePath = join(imagesDir, `codemode-image-${Date.now()}-${randomUUID()}${extension}`);
      await writeFile(filePath, bytes);
      return `[Image saved to ${filePath} (${image.mimeType}, ${bytes.length} bytes)]`;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return `[Image (${image.mimeType}, ${bytes.length} bytes) could not be saved: ${message}]`;
    }
  };
  return await Promise.all(
    images.map((image) => {
      const cacheKey = `${image.mimeType}\0${image.data}`;
      let pending = savedNotes.get(cacheKey);
      if (!pending) {
        pending = saveOne(image);
        savedNotes.set(cacheKey, pending);
      }
      return pending;
    }),
  );
}

export function formatNotebookMemory(memory: NotebookMemoryUsage): string {
  const ratio = memory.heapLimitBytes > 0 ? memory.heapUsedBytes / memory.heapLimitBytes : 0;
  const pressure =
    ratio >= 0.9
      ? " · CRITICAL: finish essential work and release unneeded notebook state"
      : ratio >= 0.8
        ? " · WARNING: release unneeded notebook state"
        : "";
  return `Notebook memory: heap ${formatBinaryBytes(memory.heapUsedBytes)} / ${formatBinaryBytes(memory.heapLimitBytes)} · RSS ${formatBinaryBytes(memory.rssBytes)}${pressure}`;
}

function formatBinaryBytes(bytes: number): string {
  const mib = bytes / (1024 * 1024);
  if (mib < 1024) return `${mib.toFixed(mib < 10 ? 1 : 0)} MiB`;
  const gib = mib / 1024;
  return `${gib.toFixed(gib < 10 ? 1 : 0)} GiB`;
}

function runningExecSessionGuidance(traces: NonNullable<RuntimeResponse["traces"]>): string[] {
  const sessionIds = new Set<number>();
  for (const trace of traces) {
    if (trace.status !== "done") continue;
    const details = trace.result?.details;
    const resultSessionId = numericSessionId(details);
    if (trace.name === "exec_command" && resultSessionId !== undefined) {
      sessionIds.add(resultSessionId);
      continue;
    }
    if (trace.name !== "write_stdin") continue;
    const inputSessionId = numericSessionId(trace.input);
    if (inputSessionId === undefined) continue;
    if (resultSessionId === undefined) sessionIds.delete(inputSessionId);
    else sessionIds.add(resultSessionId);
  }
  return [...sessionIds].map(formatRunningExecSessionGuidance);
}

export function formatRunningExecSessionGuidance(sessionId: number): string {
  return `Session ${sessionId} still running. Resume near completion with tools.write_stdin and an appropriate yield_time_ms; do not use wait`;
}

function numericSessionId(value: BoundaryValue): number | undefined {
  if (value && isObjectValue(value) && "session_id" in value && isNumberValue(value.session_id))
    return value.session_id;
  return undefined;
}

function toPiContent(
  item: RuntimeContentItem,
): { type: "text"; text: string } | { type: "image"; data: string; mimeType: string } | undefined {
  if (item.type === "input_text" && isStringValue(item.text))
    return { type: "text", text: item.text };
  if (item.type === "input_image" && isStringValue(item.image_url)) {
    const match = item.image_url.match(/^data:([^;,]+);base64,(.+)$/s);
    if (match) return { type: "image", mimeType: match[1]!, data: match[2]! };
  }
  return undefined;
}

function truncateTextContent<T extends { type: string; text?: string }>(
  content: T[],
  maxChars: number,
): T[] {
  let remaining = maxChars;
  let truncated = false;
  const output: T[] = [];
  for (const item of content) {
    if (item.type !== "text" || !isStringValue(item.text)) {
      output.push(item);
      continue;
    }
    if (remaining <= 0) {
      if (!truncated) output.push({ ...item, text: "[Output truncated]" });
      truncated = true;
      continue;
    }
    if (item.text.length <= remaining) {
      remaining -= item.text.length;
      output.push(item);
      continue;
    }
    const text = `${item.text.slice(0, remaining)}\n[Output truncated]`;
    remaining = 0;
    truncated = true;
    output.push({ ...item, text });
  }
  return output;
}
