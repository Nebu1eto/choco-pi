import {
  sliceByColumn,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { DiffFile, DiffLine, DiffRenderOptions, DiffWrapMode } from "../types.ts";
import { splitRowPairs } from "./split-rows.ts";

export const MIN_SPLIT_WIDTH = 96;

export type DiffFileRenderOptions = DiffRenderOptions & {
  foldReason?: (hunkId: string) => string | undefined;
  intraline?: IntralineBudget;
};

export type DiffLineSpan = { start: number; end: number };

export type RenderedDiffHunk = {
  lines: string[];
  lineSpans?: readonly DiffLineSpan[];
};

export const INTRALINE_MAX_TOKENS = 128;
export const INTRALINE_RENDER_CELLS = 1_048_576;
export const HIGHLIGHT_FRAME_CHARS = 1_048_576;
export const HIGHLIGHT_MAX_LINE_CHARS = 4_096;
export const DISPLAY_SCAN_UNITS = 16_384;

export type IntralineBudget = {
  remaining: number;
  spent: number;
  pairs: number;
  fallbacks: number;
  highlightRemaining: number;
  highlightSkipped: number;
};

export function createIntralineBudget(
  cells = INTRALINE_RENDER_CELLS,
  highlightChars = HIGHLIGHT_FRAME_CHARS,
): IntralineBudget {
  return {
    remaining: cells,
    spent: 0,
    pairs: 0,
    fallbacks: 0,
    highlightRemaining: highlightChars,
    highlightSkipped: 0,
  };
}

let frameBudget: IntralineBudget | undefined;

export function withRenderBudget<T>(budget: IntralineBudget, render: () => T): T {
  const outer = frameBudget;
  frameBudget = outer ?? budget;
  try {
    return render();
  } finally {
    frameBudget = outer;
  }
}

export type DiffStyleColor =
  | "accent"
  | "borderMuted"
  | "dim"
  | "muted"
  | "toolDiffAdded"
  | "toolDiffRemoved"
  | "toolDiffContext";

export type DiffStyleBackground = "toolSuccessBg" | "toolErrorBg";

export type DiffStyler = {
  fg(color: DiffStyleColor, text: string): string;
  inverse(text: string): string;
  bg?(color: DiffStyleBackground, text: string): string;
  getFgAnsi?(color: DiffStyleColor): string;
  getBgAnsi?(color: DiffStyleBackground): string;
  getColorMode?(): "truecolor" | "256color";
};

type Span = { start: number; end: number };
type Rgb = readonly [red: number, green: number, blue: number];

const plainStyler: DiffStyler = {
  fg: (_color, text) => text,
  inverse: (text) => text,
};

function normalized(text: string): string {
  return text.replaceAll("\t", "   ");
}

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function displayed(text: string, columns: number | undefined): string {
  const capped = text.length > DISPLAY_SCAN_UNITS;
  const scanned = capped ? text.slice(0, DISPLAY_SCAN_UNITS) : text;
  if (columns === undefined) {
    if (!capped) return normalized(scanned);
    let shown = "";
    let lastLength = 0;
    for (const { segment } of GRAPHEMES.segment(scanned)) {
      const piece = normalized(segment);
      shown += piece;
      lastLength = piece.length;
    }
    return `${shown.slice(0, shown.length - lastLength)}…`;
  }
  let shown = "";
  let width = 0;
  let lastLength = 0;
  for (const { segment } of GRAPHEMES.segment(scanned)) {
    const piece = normalized(segment);
    shown += piece;
    lastLength = piece.length;
    width += visibleWidth(piece);
    if (width > columns) return shown;
  }
  return capped ? `${shown.slice(0, shown.length - lastLength)}…` : shown;
}

function displayedLines(lines: readonly DiffLine[], columns: number | undefined): string[] {
  return lines.map((line) => displayed(line.text, columns));
}

function highlightedLines(
  lines: readonly DiffLine[],
  plain: readonly string[],
  options: DiffRenderOptions,
  budget: IntralineBudget,
): string[] {
  if (lines.length === 0) return [];
  if (lines.some((line) => line.text.length > HIGHLIGHT_MAX_LINE_CHARS)) return [...plain];
  const source = lines.map((line) => normalized(line.text));
  const characters = source.reduce((total, line) => total + line.length + 1, 0);
  if (characters > budget.highlightRemaining) {
    budget.highlightSkipped += 1;
    return [...plain];
  }
  budget.highlightRemaining -= characters;
  try {
    const highlighted = options.highlight(source.join("\n"));
    return highlighted.length === source.length ? highlighted : [...plain];
  } catch {
    return [...plain];
  }
}

function tokenKind(segment: string): "word" | "space" | "other" {
  if (/^[\p{L}\p{N}_]/u.test(segment)) return "word";
  return /^\s/u.test(segment) ? "space" : "other";
}

function tokenRanges(text: string): Array<{ value: string; start: number; end: number }> {
  const tokens: Array<{ value: string; start: number; end: number }> = [];
  let kind: "word" | "space" | "other" | undefined;
  for (const { segment, index } of GRAPHEMES.segment(text)) {
    const next = tokenKind(segment);
    const last = tokens.at(-1);
    if (last && next === kind && next !== "other") {
      last.value += segment;
      last.end = index + segment.length;
    } else {
      tokens.push({ value: segment, start: index, end: index + segment.length });
    }
    kind = next;
  }
  return tokens;
}

function changedTokenSpans(
  oldText: string,
  newText: string,
  budget: IntralineBudget,
): [Span[], Span[]] | undefined {
  const oldTokens = tokenRanges(oldText);
  const newTokens = tokenRanges(newText);
  let prefix = 0;
  while (
    prefix < oldTokens.length &&
    prefix < newTokens.length &&
    oldTokens[prefix].value === newTokens[prefix].value
  )
    prefix += 1;
  let suffix = 0;
  while (
    suffix < oldTokens.length - prefix &&
    suffix < newTokens.length - prefix &&
    oldTokens[oldTokens.length - 1 - suffix].value ===
      newTokens[newTokens.length - 1 - suffix].value
  )
    suffix += 1;
  const oldMiddle = oldTokens.slice(prefix, oldTokens.length - suffix);
  const newMiddle = newTokens.slice(prefix, newTokens.length - suffix);
  const cells = (oldMiddle.length + 1) * (newMiddle.length + 1);
  if (
    oldMiddle.length > INTRALINE_MAX_TOKENS ||
    newMiddle.length > INTRALINE_MAX_TOKENS ||
    cells > budget.remaining
  )
    return undefined;
  budget.remaining -= cells;
  budget.spent += cells;
  const [oldSpans, newSpans] = middleChanges(oldMiddle, newMiddle);
  return [oldSpans, newSpans];
}

type Token = { value: string; start: number; end: number };

function middleChanges(oldTokens: readonly Token[], newTokens: readonly Token[]): [Span[], Span[]] {
  const common = Array.from(
    { length: oldTokens.length + 1 },
    () => new Uint32Array(newTokens.length + 1),
  );
  for (let oldIndex = oldTokens.length - 1; oldIndex >= 0; oldIndex -= 1) {
    for (let newIndex = newTokens.length - 1; newIndex >= 0; newIndex -= 1) {
      common[oldIndex][newIndex] =
        oldTokens[oldIndex].value === newTokens[newIndex].value
          ? common[oldIndex + 1][newIndex + 1] + 1
          : Math.max(common[oldIndex + 1][newIndex], common[oldIndex][newIndex + 1]);
    }
  }

  const oldChanged = Array.from({ length: oldTokens.length }, () => true);
  const newChanged = Array.from({ length: newTokens.length }, () => true);
  let oldIndex = 0;
  let newIndex = 0;
  while (oldIndex < oldTokens.length && newIndex < newTokens.length) {
    if (oldTokens[oldIndex].value === newTokens[newIndex].value) {
      oldChanged[oldIndex] = false;
      newChanged[newIndex] = false;
      oldIndex += 1;
      newIndex += 1;
    } else if (common[oldIndex + 1][newIndex] >= common[oldIndex][newIndex + 1]) {
      oldIndex += 1;
    } else {
      newIndex += 1;
    }
  }

  return [mergeChangedRanges(oldTokens, oldChanged), mergeChangedRanges(newTokens, newChanged)];
}

function mergeChangedRanges(
  tokens: ReadonlyArray<{ start: number; end: number }>,
  changed: readonly boolean[],
): Span[] {
  const spans: Span[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    if (!changed[index]) continue;
    const token = tokens[index];
    const previous = spans.at(-1);
    if (previous?.end === token.start) previous.end = token.end;
    else spans.push({ start: token.start, end: token.end });
  }
  return spans;
}

function pairedChanges(
  plain: readonly string[],
  lines: readonly DiffLine[],
  budget: IntralineBudget,
): Map<number, Span[]> {
  const changes = new Map<number, Span[]>();
  let index = 0;
  while (index < lines.length) {
    if (lines[index].kind !== "del") {
      index += 1;
      continue;
    }
    const deletedStart = index;
    while (index < lines.length && lines[index].kind === "del") index += 1;
    const addedStart = index;
    while (index < lines.length && lines[index].kind === "add") index += 1;
    const pairs = Math.min(addedStart - deletedStart, index - addedStart);
    for (let pair = 0; pair < pairs; pair += 1) {
      const deletedIndex = deletedStart + pair;
      const addedIndex = addedStart + pair;
      budget.pairs += 1;
      const spans = changedTokenSpans(plain[deletedIndex], plain[addedIndex], budget);
      if (spans === undefined) {
        budget.fallbacks += 1;
        continue;
      }
      const [deleted, added] = spans;
      changes.set(deletedIndex, deleted);
      changes.set(addedIndex, added);
    }
  }
  return changes;
}

function lineColor(kind: DiffLine["kind"]): DiffStyleColor {
  if (kind === "add") return "toolDiffAdded";
  if (kind === "del") return "toolDiffRemoved";
  return "toolDiffContext";
}

function lineBackground(kind: DiffLine["kind"]): DiffStyleBackground | undefined {
  if (kind === "add") return "toolSuccessBg";
  if (kind === "del") return "toolErrorBg";
  return undefined;
}

function truecolorRgb(ansi: string, layer: 38 | 48): Rgb | undefined {
  const match = new RegExp(`\\u001b\\[${layer};2;(\\d+);(\\d+);(\\d+)m`).exec(ansi);
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function changedSpanBackground(kind: DiffLine["kind"], styler: DiffStyler): string | undefined {
  const background = lineBackground(kind);
  if (
    !background ||
    !styler.getBgAnsi ||
    !styler.getFgAnsi ||
    styler.getColorMode?.() !== "truecolor"
  )
    return undefined;
  const base = truecolorRgb(styler.getBgAnsi(background), 48);
  const foreground = truecolorRgb(styler.getFgAnsi(lineColor(kind)), 38);
  if (!base || !foreground) return undefined;
  const blend = (index: 0 | 1 | 2) =>
    Math.round(base[index] + (foreground[index] - base[index]) * 0.4);
  const stronger: Rgb = [blend(0), blend(1), blend(2)];
  return `\u001b[48;2;${stronger.join(";")}m`;
}

function emphasize(
  highlighted: string,
  plain: string,
  spans: readonly Span[] | undefined,
  kind: DiffLine["kind"],
  styler: DiffStyler,
): string {
  if (!spans?.length) return highlighted;
  const strongerBackground = changedSpanBackground(kind, styler);
  let result = "";
  let column = 0;
  let measuredAt = 0;
  let measuredWidth = 0;
  const columnOf = (offset: number) => {
    measuredWidth += visibleWidth(plain.slice(measuredAt, offset));
    measuredAt = offset;
    return measuredWidth;
  };
  for (const span of spans) {
    const start = columnOf(span.start);
    const end = columnOf(span.end);
    result += sliceByColumn(highlighted, column, start - column, true);
    const changed = sliceByColumn(highlighted, start, end - start, true);
    result += strongerBackground
      ? `${strongerBackground}${injectBackgroundAfterResets(changed, strongerBackground)}\u001b[49m`
      : styler.inverse(changed);
    column = end;
  }
  result += sliceByColumn(highlighted, column, Math.max(0, columnOf(plain.length) - column), true);
  return result;
}

const ANSI_STYLE_SEQUENCE = new RegExp(String.raw`\u001b\[([\d;:]*)m`, "g");
const ANSI_BACKGROUND_START = new RegExp(String.raw`\u001b\[48[;:]`, "y");
const ANSI_CHUNK_CLOSE = "\u001b[27m\u001b[22;23;24;39;49m";

function wrapCode(code: string, width: number, wrap: DiffWrapMode): string[] {
  if (wrap !== "soft-wrap" || width < 2 || visibleWidth(code) <= width) return [code];
  const wrapped = wrapTextWithAnsi(code, width);
  if (wrapped.length === 0) return [code];
  return wrapped.map((chunk) => (chunk.includes("\u001b") ? `${chunk}${ANSI_CHUNK_CLOSE}` : chunk));
}

function injectBackgroundAfterResets(text: string, backgroundAnsi: string): string {
  return text.replace(
    ANSI_STYLE_SEQUENCE,
    (sequence, parameters: string, offset: number, source: string) => {
      const values = parameters === "" ? ["0"] : parameters.split(/[;:]/);
      const resetsBackground = values.includes("0") || values.includes("49");
      ANSI_BACKGROUND_START.lastIndex = offset + sequence.length;
      const nextSequenceSetsBackground = ANSI_BACKGROUND_START.test(source);
      return resetsBackground && !nextSequenceSetsBackground
        ? `${sequence}${backgroundAnsi}`
        : sequence;
    },
  );
}

function renderCodeLine(
  line: string,
  kind: DiffLine["kind"],
  width: number,
  styler: DiffStyler,
): string {
  const background = lineBackground(kind);
  if (!background || !styler.bg || !styler.getBgAnsi) {
    return truncateToWidth(line, width, "…");
  }
  const backgroundAnsi = styler.getBgAnsi(background);
  if (!backgroundAnsi) return truncateToWidth(line, width, "…");
  const clipped = truncateToWidth(line, width, "…", true);
  return styler.bg(background, injectBackgroundAfterResets(clipped, backgroundAnsi));
}

function marker(kind: DiffLine["kind"]): string {
  if (kind === "add") return "+";
  if (kind === "del") return "-";
  return " ";
}

function numberWidth(file: DiffFile, side: "old" | "new"): number {
  let maximum = 1;
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      maximum = Math.max(maximum, side === "old" ? (line.oldLine ?? 0) : (line.newLine ?? 0));
    }
  }
  return String(maximum).length;
}

function gutter(value: number | undefined, width: number): string {
  return value === undefined ? " ".repeat(width) : String(value).padStart(width);
}

export function leadingColumns(text: string, tabColumns: number): number {
  let columns = 0;
  for (const character of text) {
    if (character === " ") columns += 1;
    else if (character === "\t") columns += tabColumns;
    else break;
  }
  return columns;
}

export function lineTextColumn(
  file: DiffFile,
  line: DiffLine | undefined,
  mode: "unified" | "split",
  width: number,
): number {
  const indentation = line ? leadingColumns(line.text, 3) : 0;
  if (mode === "unified") {
    return numberWidth(file, "old") + 1 + numberWidth(file, "new") + 5 + indentation;
  }
  if (line?.kind === "del") return numberWidth(file, "old") + 3 + indentation;
  const leftWidth = Math.floor((width - 3) / 2);
  return leftWidth + 3 + numberWidth(file, "new") + 3 + indentation;
}

type RenderedHunkBody = {
  lines: string[];
  lineSpans: DiffLineSpan[];
};

function renderUnifiedHunk(
  file: DiffFile,
  lines: readonly DiffLine[],
  options: DiffRenderOptions,
  budget: IntralineBudget,
  styler: DiffStyler,
): RenderedHunkBody {
  const width = Math.max(1, options.width);
  const wrap = options.wrap ?? "ellipsis";
  const oldWidth = numberWidth(file, "old");
  const newWidth = numberWidth(file, "new");
  const plainLines = displayedLines(lines, wrap === "soft-wrap" ? undefined : width);
  const highlighted = highlightedLines(lines, plainLines, options, budget);
  const changes = pairedChanges(plainLines, lines, budget);
  const renderedLines: string[] = [];
  const lineSpans: DiffLineSpan[] = [];
  const continuationBlank = `${" ".repeat(oldWidth)} ${" ".repeat(newWidth)} │   `;
  lines.forEach((line, index) => {
    const start = renderedLines.length;
    const plain = plainLines[index];
    const code = emphasize(highlighted[index], plain, changes.get(index), line.kind, styler);
    const prefix = `${gutter(line.oldLine, oldWidth)} ${gutter(line.newLine, newWidth)} │ ${marker(line.kind)} `;
    const color = lineColor(line.kind);
    const chunks = wrapCode(code, width - visibleWidth(prefix), wrap);
    const styledPrefix = styler.fg(color, prefix);
    const styledContinuation = chunks.length > 1 ? styler.fg(color, continuationBlank) : "";
    chunks.forEach((chunk, chunkIndex) => {
      const lead = chunkIndex === 0 ? styledPrefix : styledContinuation;
      renderedLines.push(renderCodeLine(`${lead}${chunk}`, line.kind, width, styler));
    });
    lineSpans.push({ start, end: renderedLines.length });
  });
  return { lines: renderedLines, lineSpans };
}

function splitSide(
  line: DiffLine | undefined,
  lineIndex: number | undefined,
  number: number | undefined,
  numberColumns: number,
  width: number,
  plainLines: readonly string[],
  highlighted: readonly string[],
  changes: ReadonlyMap<number, Span[]>,
  styler: DiffStyler,
  wrap: DiffWrapMode,
): string[] {
  if (!line || lineIndex === undefined) return [" ".repeat(width)];
  const prefix = `${gutter(number, numberColumns)} ${marker(line.kind)} `;
  const contentWidth = Math.max(0, width - visibleWidth(prefix));
  const plain = plainLines[lineIndex];
  const code = emphasize(highlighted[lineIndex], plain, changes.get(lineIndex), line.kind, styler);
  const color = lineColor(line.kind);
  const chunks = wrapCode(code, contentWidth, wrap);
  const styledPrefix = styler.fg(color, prefix);
  const styledContinuation =
    chunks.length > 1 ? styler.fg(color, `${" ".repeat(numberColumns)}   `) : "";
  return chunks.map((chunk, chunkIndex) => {
    const lead = chunkIndex === 0 ? styledPrefix : styledContinuation;
    const rendered = `${lead}${truncateToWidth(chunk, contentWidth, "…", true)}`;
    return renderCodeLine(rendered, line.kind, width, styler);
  });
}

function renderSplitHunk(
  file: DiffFile,
  lines: readonly DiffLine[],
  options: DiffRenderOptions,
  budget: IntralineBudget,
  styler: DiffStyler,
): RenderedHunkBody {
  const dividerWidth = 3;
  const wrap = options.wrap ?? "ellipsis";
  const leftWidth = Math.floor((options.width - dividerWidth) / 2);
  const rightWidth = options.width - dividerWidth - leftWidth;
  const oldWidth = numberWidth(file, "old");
  const newWidth = numberWidth(file, "new");
  const plainLines = displayedLines(
    lines,
    wrap === "soft-wrap" ? undefined : Math.max(1, options.width),
  );
  const highlighted = highlightedLines(lines, plainLines, options, budget);
  const changes = pairedChanges(plainLines, lines, budget);
  const renderedLines: string[] = [];
  const lineSpans: DiffLineSpan[] = Array.from({ length: lines.length }, () => ({
    start: 0,
    end: 1,
  }));
  const divider = styler.fg("borderMuted", " │ ");
  const emptyLeft = " ".repeat(leftWidth);
  const emptyRight = " ".repeat(rightWidth);
  for (const [leftIndex, rightIndex] of splitRowPairs(lines)) {
    const start = renderedLines.length;
    const left = leftIndex === undefined ? undefined : lines[leftIndex];
    const right = rightIndex === undefined ? undefined : lines[rightIndex];
    const leftRows = splitSide(
      left,
      leftIndex,
      left?.oldLine,
      oldWidth,
      leftWidth,
      plainLines,
      highlighted,
      changes,
      styler,
      wrap,
    );
    const rightRows = splitSide(
      right,
      rightIndex,
      right?.newLine,
      newWidth,
      rightWidth,
      plainLines,
      highlighted,
      changes,
      styler,
      wrap,
    );
    const count = Math.max(leftRows.length, rightRows.length);
    for (let row = 0; row < count; row += 1) {
      renderedLines.push(`${leftRows[row] ?? emptyLeft}${divider}${rightRows[row] ?? emptyRight}`);
    }
    const span = { start, end: renderedLines.length };
    if (leftIndex !== undefined) lineSpans[leftIndex] = span;
    if (rightIndex !== undefined) lineSpans[rightIndex] = span;
  }
  return { lines: renderedLines, lineSpans };
}

export function effectiveDiffMode(options: DiffRenderOptions): DiffRenderOptions["mode"] {
  return options.mode === "split" && options.width >= MIN_SPLIT_WIDTH ? "split" : "unified";
}

export function renderDiffFileHeader(file: DiffFile, styler: DiffStyler = plainStyler): string {
  const path =
    file.oldPath && file.oldPath !== file.path ? `${file.oldPath} → ${file.path}` : file.path;
  return [
    styler.fg("accent", path),
    `  ${styler.fg("toolDiffAdded", `+${file.additions}`)}`,
    ` ${styler.fg("toolDiffRemoved", `-${file.deletions}`)}`,
  ].join("");
}

export function renderDiffFileHunks(
  file: DiffFile,
  options: DiffFileRenderOptions,
  styler: DiffStyler = plainStyler,
): RenderedDiffHunk[] {
  const width = Math.max(1, options.width);
  const mode = effectiveDiffMode(options);
  const budget = options.intraline ?? frameBudget ?? createIntralineBudget();
  const hunks: RenderedDiffHunk[] = [];

  for (const hunk of file.hunks) {
    if (options.fold(hunk.id)) {
      const reason = options.foldReason?.(hunk.id) ?? "collapsed by caller";
      hunks.push({
        lines: [truncateToWidth(styler.fg("dim", `… ${hunk.header} (${reason})`), width, "…")],
      });
      continue;
    }
    const header = truncateToWidth(styler.fg("muted", hunk.header), width, "…");
    const body =
      mode === "split"
        ? renderSplitHunk(file, hunk.lines, options, budget, styler)
        : renderUnifiedHunk(file, hunk.lines, options, budget, styler);
    hunks.push({
      lines: [header, ...body.lines],
      lineSpans: body.lineSpans.map((span) => ({ start: span.start + 1, end: span.end + 1 })),
    });
  }
  return hunks;
}

export function renderDiffFile(
  file: DiffFile,
  options: DiffFileRenderOptions,
  styler: DiffStyler = plainStyler,
): string[] {
  const width = Math.max(1, options.width);
  return [
    truncateToWidth(renderDiffFileHeader(file, styler), width, "…"),
    ...renderDiffFileHunks(file, options, styler).flatMap((hunk) => hunk.lines),
  ];
}
