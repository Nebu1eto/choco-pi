import type { AppKeybinding } from "@earendil-works/pi-coding-agent";
import {
  CURSOR_MARKER,
  decodePrintableKey,
  getKeybindings,
  isKeyRelease,
  type Keybinding,
  type KeyId,
  matchesKey,
  stripTerminalSequences,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  visibleWidth,
} from "@earendil-works/pi-tui";

export type TextPosition = { line: number; col: number };

export type SelectableEditor = {
  lines(): string[] | undefined;
  cursor(): TextPosition | undefined;
  paddingX(): number;
  mouse(event: TuiMouseEvent): TuiMouseEventResult | undefined;
  input(data: string): void;
  menuOpen(): boolean;
};

export type CopyOutcome = { copied: true } | { copied: false; message: string };

export type SelectionClipboard = {
  write(text: string): Promise<void>;
  copyOnSelect(): boolean;
  report(outcome: CopyOutcome): void;
};

export type VisualLine = {
  text: string;
  line: number;
  start: number;
  end: number;
  last: boolean;
};

type Chunk = Pick<VisualLine, "text" | "start" | "end">;
type Segment = { segment: string; index: number };

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const PASTE_MARKERS = /\[paste #\d+( (\+\d+ lines|\d+ chars))?\]/g;
const PASTE_MARKER = /^\[paste #\d+( (\+\d+ lines|\d+ chars))?\]$/;
const CJK =
  /[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}\p{Script_Extensions=Bopomofo}]/u;

const isPasteMarker = (text: string) => text.length >= 10 && PASTE_MARKER.test(text);
const isSpace = (text: string) => !isPasteMarker(text) && /\s/.test(text);
const isCjk = (text: string) => !isPasteMarker(text) && CJK.test(text);

function graphemesOf(text: string): Segment[] {
  return Array.from(GRAPHEMES.segment(text), ({ segment, index }) => ({ segment, index }));
}

function segmentsOf(line: string): Segment[] {
  const graphemes = graphemesOf(line);
  if (!line.includes("[paste #")) return graphemes;
  const markers = Array.from(line.matchAll(PASTE_MARKERS), (match) => ({
    start: match.index,
    end: match.index + match[0].length,
  }));
  const merged: Segment[] = [];
  for (const grapheme of graphemes) {
    const marker = markers.find(
      (span) => grapheme.index >= span.start && grapheme.index < span.end,
    );
    if (!marker) merged.push(grapheme);
    else if (grapheme.index === marker.start) {
      merged.push({ segment: line.slice(marker.start, marker.end), index: marker.start });
    }
  }
  return merged;
}

class LineWrapper {
  private readonly chunks: Chunk[] = [];
  private width = 0;
  private chunkStart = 0;
  private wrapAt = -1;
  private wrapWidth = 0;

  constructor(
    private readonly line: string,
    private readonly maxWidth: number,
  ) {}

  wrap(segments: Segment[]): Chunk[] {
    segments.forEach(({ segment, index }, at) => {
      this.place(segment, index, segments[at + 1]);
    });
    this.cut(this.chunkStart, this.line.length);
    return this.chunks;
  }

  private place(segment: string, index: number, next: Segment | undefined): void {
    const segmentWidth = visibleWidth(segment);
    if (this.width + segmentWidth > this.maxWidth) this.breakBefore(index, segmentWidth);
    const inner = segmentWidth > this.maxWidth ? graphemesOf(segment) : [];
    if (inner.length > 1) {
      this.placeOversized(segment, index, inner);
      return;
    }
    this.width += segmentWidth;
    if (next && breaksBetween(segment, next.segment)) {
      this.wrapAt = next.index;
      this.wrapWidth = this.width;
    }
  }

  private breakBefore(index: number, segmentWidth: number): void {
    if (this.wrapAt >= 0 && this.width - this.wrapWidth + segmentWidth <= this.maxWidth) {
      this.cut(this.chunkStart, this.wrapAt);
      this.chunkStart = this.wrapAt;
      this.width -= this.wrapWidth;
    } else if (this.chunkStart < index) {
      this.cut(this.chunkStart, index);
      this.chunkStart = index;
      this.width = 0;
    }
    this.wrapAt = -1;
  }

  private placeOversized(segment: string, index: number, inner: Segment[]): void {
    const parts = wrapLine(segment, this.maxWidth, inner);
    for (const part of parts.slice(0, -1)) this.cut(index + part.start, index + part.end);
    const tail = parts.at(-1);
    this.chunkStart = index + (tail?.start ?? 0);
    this.width = visibleWidth(tail?.text ?? "");
    this.wrapAt = -1;
  }

  private cut(start: number, end: number): void {
    this.chunks.push({ text: this.line.slice(start, end), start, end });
  }
}

function breaksBetween(segment: string, next: string): boolean {
  const breaksAfterSpace = isSpace(segment) && !isSpace(next);
  const breaksBesideCjk = !isSpace(segment) && !/\s/.test(next) && (isCjk(segment) || isCjk(next));
  return breaksAfterSpace || breaksBesideCjk;
}

function wrapLine(line: string, maxWidth: number, segments: Segment[]): Chunk[] {
  if (!line || maxWidth <= 0) return [{ text: "", start: 0, end: 0 }];
  if (visibleWidth(line) <= maxWidth) return [{ text: line, start: 0, end: line.length }];
  return new LineWrapper(line, maxWidth).wrap(segments);
}

export function visualLines(lines: readonly string[], width: number): VisualLine[] {
  const rows: VisualLine[] = [];
  lines.forEach((text, line) => {
    const chunks = wrapLine(text, width, segmentsOf(text));
    chunks.forEach((chunk, index) => {
      rows.push({ ...chunk, line, last: index === chunks.length - 1 });
    });
  });
  return rows.length > 0 ? rows : [{ text: "", line: 0, start: 0, end: 0, last: true }];
}

function compare(a: TextPosition, b: TextPosition): number {
  return a.line === b.line ? a.col - b.col : a.line - b.line;
}

function unitsBefore(lines: readonly string[], at: TextPosition): number {
  let units = at.col;
  for (let line = 0; line < at.line; line += 1) units += (lines[line]?.length ?? 0) + 1;
  return units;
}

function unitsIn(lines: readonly string[]): number {
  return lines.reduce((units, line) => units + line.length + 1, -1);
}

const SELECTED = "\x1b[7m";
const UNSELECTED = "\x1b[27m";
const BACKSPACE = "\x7f";
const FORWARD_DELETE = "\x1b[3~";
const KILL_TO_LINE_START = "\x15";
const KILL_TO_LINE_END = "\x0b";
const MESSAGE_COPY: AppKeybinding = "app.message.copy";

function copies(data: string): boolean {
  const keys = getKeybindings();
  return (
    keys.matches(data, "tui.input.copy") ||
    keys.matches(data, MESSAGE_COPY) ||
    matchesKey(data, "super+c")
  );
}

function selectsAll(data: string): boolean {
  return (
    matchesKey(data, "super+a") || (process.platform !== "darwin" && matchesKey(data, "ctrl+a"))
  );
}

function cuts(data: string): boolean {
  return matchesKey(data, "ctrl+x") || matchesKey(data, "super+x");
}

const DELETING = [
  "tui.editor.deleteCharBackward",
  "tui.editor.deleteCharForward",
  "tui.editor.deleteWordBackward",
  "tui.editor.deleteWordForward",
  "tui.editor.deleteToLineStart",
  "tui.editor.deleteToLineEnd",
] as const;

function insertsText(data: string): boolean {
  if (data.includes("\x1b[200~")) return true;
  const keys = getKeybindings();
  if (keys.matches(data, "tui.input.newLine") || keys.matches(data, "tui.editor.yank")) return true;
  if (matchesKey(data, "shift+space") || decodePrintableKey(data) !== undefined) return true;
  const code = data.charCodeAt(0);
  return code >= 32 && code !== 127;
}

type Selection = {
  anchor: TextPosition;
  focus: TextPosition;
  text: string;
};

type Shown = { pad: number; rows: VisualLine[] };

type Layout = { pad: number; all: VisualLine[]; cursorLine: number };

type Arrow = "left" | "right" | "up" | "down";

const ARROWS: readonly { arrow: Arrow; shifted: KeyId; key: string; binding: CursorBinding }[] = [
  { arrow: "left", shifted: "shift+left", key: "\x1b[D", binding: "tui.editor.cursorLeft" },
  { arrow: "right", shifted: "shift+right", key: "\x1b[C", binding: "tui.editor.cursorRight" },
  { arrow: "up", shifted: "shift+up", key: "\x1b[A", binding: "tui.editor.cursorUp" },
  { arrow: "down", shifted: "shift+down", key: "\x1b[B", binding: "tui.editor.cursorDown" },
];
type CursorBinding =
  | "tui.editor.cursorLeft"
  | "tui.editor.cursorRight"
  | "tui.editor.cursorUp"
  | "tui.editor.cursorDown"
  | "tui.editor.cursorLineStart"
  | "tui.editor.cursorLineEnd";
const LINE_START = "\x01";
const LINE_END = "\x05";
const DOWN = "\x1b[B";
const PAGE_DOWN = "\x1b[6~";
const ESCAPE = "\x1b";

export type TextOrigin = { top: number; left: number };

type Drag = { rows: number; width: number; row: number; col: number };

export class EditorSelection {
  private selection: Selection | undefined;
  private drag: Drag | undefined;
  private drawn: { width: number; frame: readonly string[] } | undefined;

  constructor(
    private readonly editor: SelectableEditor,
    private readonly clipboard: SelectionClipboard,
  ) {}

  get active(): boolean {
    return this.range() !== undefined;
  }

  decorate(width: number, frame: readonly string[]): readonly string[] {
    this.drawn = { width, frame };
    const range = this.range();
    if (!range) return frame;
    try {
      const shown = this.shown();
      const cursor = this.editor.cursor();
      if (shown && cursor) return highlight(frame, shown, range, cursor);
    } catch {}
    this.selection = undefined;
    return frame;
  }

  mouse(event: TuiMouseEvent, origin: TextOrigin): TuiMouseEventResult | undefined {
    const drag = this.drag;
    if (drag && (event.type === "drag" || event.type === "release")) {
      return this.continueDrag(event, origin, drag);
    }
    if (event.type !== "press" || event.button !== "left") return undefined;
    return this.startDrag(event, origin);
  }

  private continueDrag(event: TuiMouseEvent, origin: TextOrigin, drag: Drag): TuiMouseEventResult {
    const row = clamp(event.y - origin.top, drag.rows - 1);
    const col = clamp(event.x - origin.left, drag.width - 1);
    const moved = row !== drag.row || col !== drag.col;
    if (moved && this.selection) {
      const focus = this.probe(event, row, col, drag.width);
      if (focus) this.selection.focus = focus;
      else this.selection = undefined;
      this.drag = { ...drag, row, col };
    }
    if (event.type === "release") this.finishDrag();
    return { handled: true, render: moved || event.type === "release" };
  }

  private finishDrag(): void {
    this.drag = undefined;
    if (!this.range()) this.selection = undefined;
    else if (this.clipboard.copyOnSelect()) this.copy();
  }

  private startDrag(event: TuiMouseEvent, origin: TextOrigin): TuiMouseEventResult | undefined {
    const selected = this.selection !== undefined;
    this.selection = undefined;
    this.drag = undefined;
    const shown = this.shown();
    const drawn = this.drawn;
    const row = event.y - origin.top;
    const col = event.x - origin.left;
    const inside = shown && drawn && row >= 0 && row < shown.rows.length && col >= 0;
    const at = inside ? this.probe(event, row, col, drawn.width) : undefined;
    const lines = this.editor.lines();
    if (!at || !lines || !shown || !drawn) {
      return selected ? { handled: true, focus: true, render: true } : undefined;
    }
    this.selection = { anchor: at, focus: at, text: lines.join("\n") };
    this.drag = { rows: shown.rows.length, width: drawn.width, row, col };
    return { handled: true, capture: true, focus: true, render: true };
  }

  key(data: string): boolean {
    if (isKeyRelease(data)) return false;
    if (selectsAll(data)) {
      this.selectAll();
      return true;
    }
    const arrow = ARROWS.find((entry) => matchesKey(data, entry.shifted));
    if (arrow) return this.extend(arrow);
    if (!this.range()) {
      this.selection = undefined;
      return false;
    }
    if (cuts(data)) {
      this.copy();
      this.remove();
      return true;
    }
    if (copies(data)) {
      this.copy();
      return true;
    }
    const keys = getKeybindings();
    if (DELETING.some((binding) => keys.matches(data, binding))) {
      this.remove();
      return true;
    }
    if (matchesKey(data, "escape")) {
      this.selection = undefined;
      return true;
    }
    if (insertsText(data)) this.remove();
    this.selection = undefined;
    return false;
  }

  private selectAll(): void {
    this.selection = undefined;
    this.drag = undefined;
    const lines = this.editor.lines();
    if (!lines) return;
    const text = lines.join("\n");
    if (text === "") return;
    this.dismissMenu();
    if (this.editor.menuOpen()) return;
    const lastLine = lines.length - 1;
    const end: TextPosition = { line: lastLine, col: lines[lastLine]?.length ?? 0 };
    const cursor = this.moveToLine(lastLine);
    if (cursor === false) return;
    if (cursor && compare(cursor, end) !== 0 && bindsTo(LINE_END, "tui.editor.cursorLineEnd")) {
      this.editor.input(LINE_END);
    }
    const placed = this.editor.cursor();
    if (!placed || compare(placed, end) !== 0 || this.editor.lines()?.join("\n") !== text) return;
    this.selection = { anchor: { line: 0, col: 0 }, focus: end, text };
  }

  private dismissMenu(): void {
    if (this.editor.menuOpen() && bindsTo(ESCAPE, "tui.select.cancel")) {
      this.editor.input(ESCAPE);
    }
  }

  private moveToLine(target: number): TextPosition | undefined | false {
    const down = downKey();
    let cursor = this.editor.cursor();
    while (cursor && cursor.line < target) {
      if (!down) return false;
      this.editor.input(down);
      const moved = this.editor.cursor();
      if (!moved || compare(moved, cursor) <= 0) return false;
      cursor = moved;
    }
    return cursor;
  }

  private extend(arrow: (typeof ARROWS)[number]): boolean {
    const lines = this.editor.lines();
    const cursor = this.editor.cursor();
    if (!lines || !cursor || this.editor.menuOpen()) return false;
    const held = this.held();
    const anchor = held?.anchor ?? cursor;
    const key = this.cursorKey(arrow, lines, cursor);
    if (key) this.editor.input(key);
    const moved = this.editor.cursor();
    const text = lines.join("\n");
    if (!moved || this.editor.lines()?.join("\n") !== text) {
      this.selection = undefined;
      return true;
    }
    this.selection = { anchor, focus: moved, text };
    if (compare(moved, cursor) !== 0) return true;
    if (compare(anchor, moved) !== 0) return true;
    this.selection = undefined;
    return false;
  }

  private cursorKey(
    arrow: (typeof ARROWS)[number],
    lines: readonly string[],
    cursor: TextPosition,
  ): string | undefined {
    const lastLine = lines.length - 1;
    if (arrow.arrow === "left") {
      return cursor.line === 0 && cursor.col === 0 ? undefined : boundKey(arrow.key, arrow.binding);
    }
    if (arrow.arrow === "right") {
      const atEnd = cursor.line === lastLine && cursor.col === (lines[lastLine]?.length ?? 0);
      return atEnd ? undefined : boundKey(arrow.key, arrow.binding);
    }
    return this.verticalKey(arrow, lines, cursor);
  }

  private verticalKey(
    { arrow, key, binding }: (typeof ARROWS)[number],
    lines: readonly string[],
    cursor: TextPosition,
  ): string | undefined {
    const layout = this.layout();
    const up = arrow === "up";
    const row = layout?.cursorLine ?? cursor.line;
    const lastRow = (layout?.all.length ?? lines.length) - 1;
    if (row !== (up ? 0 : lastRow)) return boundKey(key, binding);
    if (up)
      return cursor.col === 0 ? undefined : boundKey(LINE_START, "tui.editor.cursorLineStart");
    const atEnd = cursor.col === (lines[cursor.line]?.length ?? 0);
    return atEnd ? undefined : boundKey(LINE_END, "tui.editor.cursorLineEnd");
  }

  private probe(
    event: TuiMouseEvent,
    row: number,
    col: number,
    width: number,
  ): TextPosition | undefined {
    this.editor.mouse({
      ...event,
      type: "click",
      button: "left",
      x: col,
      y: row + 1,
      width,
      clickCount: 1,
    });
    return this.editor.cursor();
  }

  private held(): Selection | undefined {
    const selection = this.selection;
    if (!selection) return undefined;
    const lines = this.editor.lines();
    const cursor = this.editor.cursor();
    if (
      !lines ||
      !cursor ||
      compare(cursor, selection.focus) !== 0 ||
      lines.join("\n") !== selection.text
    ) {
      this.selection = undefined;
      return undefined;
    }
    return selection;
  }

  private range(): SelectedRange | undefined {
    const selection = this.held();
    if (!selection) return undefined;
    const order = compare(selection.anchor, selection.focus);
    if (order === 0) return undefined;
    return order < 0
      ? { start: selection.anchor, end: selection.focus }
      : { start: selection.focus, end: selection.anchor };
  }

  private copy(): void {
    const range = this.range();
    const lines = this.editor.lines();
    if (!range || !lines) return;
    const text = lines
      .join("\n")
      .slice(unitsBefore(lines, range.start), unitsBefore(lines, range.end));
    void this.write(text);
  }

  private async write(text: string): Promise<void> {
    let outcome: CopyOutcome;
    try {
      await this.clipboard.write(text);
      outcome = { copied: true };
    } catch (error) {
      const reason = error instanceof Error ? error.message : "";
      outcome = { copied: false, message: reason ? `Copy failed: ${reason}` : "Copy failed" };
    }
    try {
      this.clipboard.report(outcome);
    } catch {}
  }

  private layout(): Layout | undefined {
    const drawn = this.drawn;
    const lines = this.editor.lines();
    const cursor = this.editor.cursor();
    if (!drawn || !lines || !cursor) return undefined;
    const pad = Math.min(
      Math.max(0, this.editor.paddingX()),
      Math.max(0, Math.floor((drawn.width - 1) / 2)),
    );
    const content = Math.max(1, drawn.width - pad * 2);
    const all = visualLines(lines, Math.max(1, content - (pad > 0 ? 0 : 1)));
    const cursorLine = all.findIndex(
      (row) =>
        row.line === cursor.line && cursor.col >= row.start && (row.last || cursor.col < row.end),
    );
    return cursorLine < 0 ? undefined : { pad, all, cursorLine };
  }

  private shown(): Shown | undefined {
    const layout = this.layout();
    const frame = this.drawn?.frame;
    if (!layout || !frame) return undefined;
    const { pad, all, cursorLine } = layout;
    const marked = frame.findIndex((row, index) => index > 0 && row.includes(CURSOR_MARKER));
    const cursorRow =
      marked > 0 ? marked : frame.findIndex((row, index) => index > 0 && row.includes("\x1b"));
    const first = cursorLine - (cursorRow - 1);
    if (cursorRow < 1 || first < 0) return undefined;
    const rows: VisualLine[] = [];
    for (let index = 1; index < frame.length; index += 1) {
      const row = all[first + index - 1];
      if (!row || !drawnAs(frame[index] ?? "", row, pad)) break;
      rows.push(row);
    }
    if (cursorRow > rows.length) return undefined;
    const below = frame[rows.length + 1];
    const cutShort = first + rows.length < all.length;
    if (cutShort && !(below !== undefined && stripTerminalSequences(below).includes("─"))) {
      return undefined;
    }
    return { pad, rows };
  }

  private remove(): void {
    const range = this.range();
    this.selection = undefined;
    const before = this.editor.lines();
    const cursor = this.editor.cursor();
    if (!range || !before || !cursor) return;
    const plan = deletionPlan(range, before, cursor);
    if (plan) this.erase(plan);
  }

  private erase(plan: DeletionPlan): void {
    let remaining = this.remainingDeletion(plan);
    for (let budget = remaining?.units ?? 0; remaining && remaining.units > 0 && budget > 0;) {
      budget -= 1;
      const wholeLine = plan.kills && remaining.inLine > 0 && remaining.inLine <= remaining.units;
      this.editor.input(wholeLine ? plan.line : plan.one);
      const next = this.remainingDeletion(plan);
      if (!next || next.units >= remaining.units) return;
      remaining = next;
    }
  }

  private remainingDeletion(plan: DeletionPlan): RemainingDeletion | undefined {
    const lines = this.editor.lines();
    const at = this.editor.cursor();
    if (!lines || !at) return undefined;
    const beforeCursor = unitsBefore(lines, at);
    if (plan.backward) return { units: beforeCursor - plan.kept, inLine: at.col };
    return {
      units: unitsIn(lines) - beforeCursor - plan.kept,
      inLine: (lines[at.line]?.length ?? 0) - at.col,
    };
  }
}

type DeletionPlan = {
  backward: boolean;
  one: string;
  line: string;
  kills: boolean;
  kept: number;
};

type RemainingDeletion = { units: number; inLine: number };

function deletionPlan(
  range: SelectedRange,
  before: readonly string[],
  cursor: TextPosition,
): DeletionPlan | undefined {
  const backward = compare(cursor, range.end) === 0;
  const one = backward ? BACKSPACE : FORWARD_DELETE;
  const line = backward ? KILL_TO_LINE_START : KILL_TO_LINE_END;
  if (!bindsTo(one, backward ? DELETING[0] : DELETING[1])) return undefined;
  const kills = bindsTo(line, backward ? DELETING[4] : DELETING[5]);
  const kept = backward
    ? unitsBefore(before, range.start)
    : unitsIn(before) - unitsBefore(before, range.end);
  return { backward, one, line, kills, kept };
}

function clamp(value: number, max: number): number {
  return Math.max(0, Math.min(max, value));
}

function bindsTo(data: string, binding: Keybinding): boolean {
  return getKeybindings().matches(data, binding);
}

function boundKey(data: string, binding: CursorBinding): string | undefined {
  return bindsTo(data, binding) ? data : undefined;
}

function downKey(): string | undefined {
  if (bindsTo(PAGE_DOWN, "tui.editor.pageDown")) return PAGE_DOWN;
  return bindsTo(DOWN, "tui.editor.cursorDown") ? DOWN : undefined;
}

function drawnAs(frameRow: string, row: VisualLine, pad: number): boolean {
  const text = stripTerminalSequences(frameRow);
  const lead = " ".repeat(pad) + row.text;
  return text.startsWith(lead) && text.slice(lead.length).trim() === "";
}

type SelectedRange = { start: TextPosition; end: TextPosition };
type Insert = { at: number; text: string };
type RowSpan = { first: number; last: number; lineBreak: number };

function rowSpan(row: VisualLine, { start, end }: SelectedRange): RowSpan {
  let from = Infinity;
  if (start.line < row.line) from = row.start;
  else if (start.line === row.line) from = start.col;
  let to = -1;
  if (end.line > row.line) to = row.end;
  else if (end.line === row.line) to = end.col;
  const lineBreak = row.last && end.line > row.line && from <= row.end ? 1 : 0;
  return { first: Math.max(from, row.start), last: Math.min(to, row.end), lineBreak };
}

function containsCursor(row: VisualLine, cursor: TextPosition): boolean {
  return cursor.line === row.line && cursor.col >= row.start && (row.last || cursor.col < row.end);
}

function selectionInserts(row: VisualLine, span: RowSpan, pad: number, length: number): Insert[] {
  const { first, last, lineBreak } = span;
  const hasText = first < last;
  if (!hasText && lineBreak === 0) return [];
  const begin = pad + (hasText ? first : row.end) - row.start;
  const stop = Math.min(length, pad + (hasText ? last : row.end) - row.start + lineBreak);
  return begin < stop
    ? [
        { at: begin, text: SELECTED },
        { at: stop, text: UNSELECTED },
      ]
    : [];
}

function applyInserts(text: string, inserts: Insert[]): string {
  let drawn = "";
  let done = 0;
  for (const insert of inserts.toSorted((a, b) => a.at - b.at)) {
    drawn += text.slice(done, insert.at) + insert.text;
    done = insert.at;
  }
  return drawn + text.slice(done);
}

function highlightRow(
  original: string,
  row: VisualLine,
  shown: Shown,
  range: SelectedRange,
  cursor: TextPosition,
): string | undefined {
  const text = stripTerminalSequences(original);
  const span = rowSpan(row, range);
  const hasCursor = containsCursor(row, cursor);
  if (span.first >= span.last && span.lineBreak === 0 && !hasCursor) return undefined;
  const inserts = selectionInserts(row, span, shown.pad, text.length);
  if (hasCursor && original.includes(CURSOR_MARKER)) {
    inserts.push({
      at: Math.min(text.length, shown.pad + cursor.col - row.start),
      text: CURSOR_MARKER,
    });
  }
  return applyInserts(text, inserts);
}

function highlight(
  frame: readonly string[],
  shown: Shown,
  range: SelectedRange,
  cursor: TextPosition,
): string[] {
  const lines = [...frame];
  shown.rows.forEach((row, index) => {
    const drawn = highlightRow(frame[index + 1] ?? "", row, shown, range, cursor);
    if (drawn !== undefined) lines[index + 1] = drawn;
  });
  return lines;
}
