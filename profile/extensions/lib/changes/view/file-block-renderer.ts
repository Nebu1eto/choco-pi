import { errorMessage } from "@choco-pi/shared/value-guards";
import { truncateToWidth } from "@earendil-works/pi-tui";
import type { FileExcerpt, FileSummary } from "../git/model.ts";
import { leadingColumns, lineTextColumn, MIN_SPLIT_WIDTH } from "../render/diff-render.ts";
import {
  BODY_INDENT,
  bodyBlock,
  bodyNote,
  hunkLineRowSpan,
  renderHunkRows,
  splitRowCount,
  type BodyAnnotation,
  type BodyBlockInput,
  type HunkRows,
} from "./body-block.ts";
import { sanitizeTerminalText as safe, terminalSafeFile } from "../terminal-text.ts";
import type { DiffFile, DiffHunk, DiffWrapMode } from "../types.ts";
import {
  excerptHeader,
  excerptLine,
  type ExcerptGroup,
  type FileItems,
  type PlacedItem,
} from "./items.ts";
import { bodyNotice, fileRow, type RowBadge } from "./rows.ts";
import { noteStatus, type DiffNote } from "../notes.ts";
import { isSensitiveFile } from "../sensitive.ts";
import type { RuntimeValue } from "../../runtime-values.ts";
import { selectedLineIndexes, type CursorRow } from "./line-cursor.ts";
import {
  type LoadedBody,
  type RenderedHunks,
  type Block,
  type HunkSpan,
  type BodyLayout,
  MIN_CACHED_BLOCKS,
  HIDDEN_CONTENTS,
  findingKey,
  renderUnifiedBody,
  renderUnifiedHunks,
} from "./changes-view-state.ts";
import { ChangesViewBody } from "./changes-view-body.ts";

type BodyWriter = {
  out: string[];
  stops: Array<CursorRow | undefined>;
  anchor: number | undefined;
  anchorEnd: number | undefined;
  hunkSpans: HunkSpan[];
};

type BodyRender = {
  file: FileSummary;
  path: string;
  width: number;
  placed: FileItems;
  notes: readonly DiffNote[];
  writer: BodyWriter;
};

type HunkLayout = {
  file: DiffFile;
  rows: RenderedHunks["rows"];
  mode: "unified" | "split";
  innerWidth: number;
  line: boolean;
  selectedHunkId: string | undefined;
};

type BodyAnnotations = {
  annotations: BodyAnnotation[];
  items: Array<{ index: number; itemId: string }>;
};

type RenderedBodyBlock = ReturnType<typeof bodyBlock>;

type PlacedBlock = { block: RenderedBodyBlock; rows: readonly number[] };

function newBodyWriter(): BodyWriter {
  return { out: [], stops: [], anchor: undefined, anchorEnd: undefined, hunkSpans: [] };
}

function writeRow(writer: BodyWriter, row: string, stop?: CursorRow): void {
  writer.out.push(row);
  writer.stops.push(stop);
}

function finishedBlock(writer: BodyWriter): Block {
  const block: Block = { lines: writer.out, stops: writer.stops };
  if (writer.anchor !== undefined) block.anchor = writer.anchor;
  if (writer.anchorEnd !== undefined) block.anchorEnd = writer.anchorEnd;
  if (writer.hunkSpans.length > 0) block.hunks = writer.hunkSpans;
  return block;
}

function placedAnchor(placed: PlacedBlock, row: number | undefined): number | undefined {
  if (row === undefined) return undefined;
  const at = placed.rows[row] ?? -1;
  return at < 0 ? undefined : at;
}

function lineRowsOf(block: RenderedBodyBlock, hunkId: string, lineIndex: number): number[] {
  const span = block.rowSpanOfLine(hunkId, lineIndex);
  if (span)
    return Array.from({ length: span.end - span.start }, (_, offset) => span.start + offset);
  const row = block.rowOfLine(hunkId, lineIndex);
  return row === undefined ? [] : [row];
}

function blockCursorStops(
  path: string,
  hunks: readonly DiffHunk[],
  block: RenderedBodyBlock,
): Array<CursorRow | undefined> {
  const blockStops = Array.from(
    { length: block.lines.length },
    (): CursorRow | undefined => undefined,
  );
  for (const hunk of hunks) {
    const start = block.hunkStart.get(hunk.id);
    if (start === undefined) continue;
    blockStops[start] = { path, hunkId: hunk.id };
    hunk.lines.forEach((_line, lineIndex) => {
      for (const row of lineRowsOf(block, hunk.id, lineIndex)) {
        if (row !== start) blockStops[row] ??= { path, hunkId: hunk.id, lineIndex };
      }
    });
  }
  return blockStops;
}

function addSpanRows(rows: Set<number>, span: { start: number; end: number } | undefined): void {
  if (!span) {
    rows.add(0);
    return;
  }
  for (let row = span.start; row < span.end; row += 1) rows.add(row);
}

export abstract class ChangesViewBlocks extends ChangesViewBody {
  protected wrapMode(): DiffWrapMode {
    return this.options.wrap?.() ?? "ellipsis";
  }

  protected badges(path: string): RowBadge[] {
    const badges: RowBadge[] = [];
    const findings = this.findings().byPath.get(path);
    if (findings && findings.length > 0) {
      const serious = findings.some((finding) => finding.class === "finding");
      badges.push({ text: `⚑${findings.length}`, color: serious ? "warning" : "muted" });
    }
    const notes = this.notes?.forPath(path).length ?? 0;
    if (notes > 0) badges.push({ text: `✎${notes}`, color: "accent" });
    const comments = this.findings().commentsByPath.get(path)?.length ?? 0;
    if (comments > 0) badges.push({ text: `●${comments}`, color: "accent" });
    if (this.rowBadges) badges.push(...this.rowBadges(path));
    return badges;
  }

  protected decorationKey(path: string): string {
    const index = this.findings();
    const ids = [
      ...(index.byPath.get(path) ?? []).map((finding) => `finding:${findingKey(finding)}`),
      ...(index.commentsByPath.get(path) ?? []).map((comment) => `comment:${comment.id}`),
    ];
    const closed = ids.filter((id) => !this.isItemOpen(id)).join("\u0001");
    return [
      this.notes?.version ?? 0,
      this.recordedVersion,
      this.commentsVersion,
      this.selectedHunk?.path === path ? this.selectedHunk.hunkId : "",
      this.selectedPath === path ? (this.selectedItem ?? "") : "",
      closed,
      this.revealed.has(path) ? 1 : 0,
      this.rowBadges ? JSON.stringify(this.rowBadges(path)) : "",
      this.selectedHunk?.path === path ? `${this.cursorLine ?? ""}/${this.anchorLine ?? ""}` : "",
      this.wrapMode(),
    ].join(",");
  }

  protected fileBlock(file: FileSummary, revision: number, width: number): Block {
    const expanded = this.expanded.has(file.path);
    const key = `${width}\u0000${revision}\u0000${file.path}\u0000${expanded ? 1 : 0}\u0000${this.decorationKey(file.path)}`;
    const cached = this.cache.get(key);
    if (cached) {
      this.cache.delete(key);
      this.cache.set(key, cached);
      return cached;
    }
    this.blockRenders += 1;
    const stops: Array<CursorRow | undefined> = [{ path: file.path }];
    const block: Block = {
      lines: [fileRow(file, expanded, width, this.styler, this.badges(file.path))],
      stops,
    };
    for (const detail of this.options.rowDetails?.(file.path, expanded) ?? []) {
      block.lines.push(bodyNote(safe(detail.text), width, this.styler, detail.color));
      stops.push(undefined);
    }
    const bodyOffset = block.lines.length;
    if (expanded) {
      const body = this.bodyBlock(file, width);
      stops.push(...(body.stops ?? []));
      block.lines.push(...body.lines);
      if (body.anchor !== undefined) block.anchor = body.anchor + bodyOffset;
      if (body.anchorEnd !== undefined) block.anchorEnd = body.anchorEnd + bodyOffset;
      if (body.hunks) {
        block.hunks = body.hunks.map((span) => ({
          ...span,
          start: span.start + bodyOffset,
          end: span.end + bodyOffset,
        }));
      }
    }
    this.cache.set(key, block);
    const kept = Math.max(MIN_CACHED_BLOCKS, 2 * this.files().length);
    for (const stale of this.cache.keys()) {
      if (this.cache.size <= kept) break;
      this.cache.delete(stale);
    }
    return block;
  }

  canShowContents(file: FileSummary): boolean {
    return !isSensitiveFile(file) || this.revealed.has(file.path);
  }

  hideRevealed(): void {
    for (const path of this.revealed) this.bodies.delete(path);
    this.revealed.clear();
    this.invalidate();
  }

  protected bodyBlock(file: FileSummary, width: number): Block {
    const path = file.path;
    const render: BodyRender = {
      file,
      path,
      width,
      placed: this.fileItems(file),
      notes: this.notes?.forPath(path) ?? [],
      writer: newBodyWriter(),
    };
    if (!this.canShowContents(file)) return this.hiddenBody(render);
    const loaded = this.bodies.get(path);
    if (!loaded) return { lines: [bodyNote("Loading…", width, this.styler, "dim")] };
    const notice = bodyNotice(loaded.body);
    if (notice !== undefined || loaded.body.kind !== "text") return this.noticeBody(render, notice);
    return this.textBody(render, loaded.body.file);
  }

  private writeItem(render: BodyRender, entry: PlacedItem, textColumn?: number): void {
    const { writer, path } = render;
    const itemId = entry.item.id;
    if (this.selectedItem === itemId && this.selectedPath === path)
      writer.anchor = writer.out.length;
    for (const row of this.itemRows(entry.item, path, render.width, textColumn)) {
      writeRow(writer, row, { path, itemId });
    }
  }

  private writeGap(render: BodyRender, hunkIndex: number): void {
    const { placed } = render;
    const here = placed.items.filter(
      (entry) => entry.place.kind === "before" && entry.place.hunkIndex === hunkIndex,
    );
    if (here.length === 0) return;
    for (const entry of here) if (!placed.groupOf.has(entry.item.id)) this.writeItem(render, entry);
    for (const group of placed.groups) {
      if (group.hunkIndex !== hunkIndex) continue;
      const members = here.filter((entry) => placed.groupOf.get(entry.item.id) === group);
      this.pushExcerpt(
        render.file,
        group,
        members,
        render.width,
        (row) => {
          writeRow(render.writer, row);
        },
        (entry, textColumn) => {
          this.writeItem(render, entry, textColumn);
        },
      );
    }
  }

  private writeEnd(render: BodyRender, hunkIds: ReadonlySet<string>): void {
    for (const entry of render.placed.items) {
      const place = entry.place;
      const lost = (place.kind === "line" || place.kind === "header") && !hunkIds.has(place.hunkId);
      if (lost) this.writeItem(render, entry);
    }
    for (const entry of render.placed.items) {
      if (entry.place.kind === "end") this.writeItem(render, entry);
    }
  }

  private writeTrailer(render: BodyRender, hunks: readonly DiffHunk[]): void {
    for (const row of this.options.fileTrailer?.(render.path, hunks, render.width) ?? []) {
      writeRow(render.writer, row);
    }
  }

  private hiddenBody(render: BodyRender): Block {
    const { writer, width } = render;
    writeRow(writer, bodyNote(HIDDEN_CONTENTS, width, this.styler, "warning"));
    for (const entry of render.placed.items) this.writeItem(render, entry);
    for (const entry of render.notes) writeRow(writer, this.noteLine(entry, false, width));
    return finishedBlock(writer);
  }

  private noticeBody(render: BodyRender, notice: string | undefined): Block {
    const { writer, width } = render;
    writeRow(writer, bodyNote(notice ?? "", width, this.styler, "dim"));
    this.writeGap(render, 0);
    this.writeEnd(render, new Set());
    for (const entry of render.notes) writeRow(writer, this.noteLine(entry, true, width));
    this.writeTrailer(render, []);
    return finishedBlock(writer);
  }

  private plainBody(raw: DiffFile, width: number, innerWidth: number, line: boolean): Block {
    const expand = this.options.expandContext;
    const plain = terminalSafeFile(
      line && expand ? { ...raw, hunks: raw.hunks.map((hunk) => expand(hunk)) } : raw,
    );
    const wrap = this.wrapMode();
    const plainLayout =
      wrap === "soft-wrap"
        ? { mode: "unified" as const, wrap, fold: () => false, foldReason: () => undefined }
        : undefined;
    return {
      lines: this.renderFileBody(plain, innerWidth, this.styler, plainLayout).map((row) =>
        truncateToWidth(BODY_INDENT + row, width, "…"),
      ),
    };
  }

  private textBody(render: BodyRender, raw: DiffFile): Block {
    const { path, width, writer } = render;
    const line = this.cursorMode === "line";
    const innerWidth = Math.max(1, width - BODY_INDENT.length);
    const selectedHunkId = this.selectedHunk?.path === path ? this.selectedHunk.hunkId : undefined;
    const decorated =
      line ||
      render.placed.items.length > 0 ||
      render.notes.length > 0 ||
      selectedHunkId !== undefined;
    if (!decorated) return this.plainBody(raw, width, innerWidth, line);
    const layout = line ? this.layout() : undefined;
    const mode = layout?.mode === "split" && innerWidth >= MIN_SPLIT_WIDTH ? "split" : "unified";
    const rendered = this.hunksRendered(path, raw, innerWidth, layout, mode);
    const hunks: HunkLayout = {
      file: rendered.file,
      rows: rendered.rows,
      mode,
      innerWidth,
      line,
      selectedHunkId,
    };
    const hunkIds = new Set(hunks.file.hunks.map((hunk) => hunk.id));
    for (const entry of render.notes) {
      if (!hunkIds.has(entry.hunkId)) writeRow(writer, this.noteLine(entry, true, width));
    }
    const annotated = this.bodyAnnotations(render, hunks, hunkIds);
    const block = bodyBlock(this.bodyBlockInput(render, hunks, annotated.annotations));
    const blockStops = blockCursorStops(path, hunks.file.hunks, block);
    const selectedItemRow = this.markItemStops(path, block, annotated, blockStops);
    const placedRows = this.writeHunks(render, hunks.file.hunks, block, blockStops);
    this.writeGap(render, hunks.file.hunks.length);
    this.writeEnd(render, hunkIds);
    this.anchorSelection(writer, { block, rows: placedRows }, selectedItemRow, hunks);
    this.writeTrailer(render, hunks.file.hunks);
    return finishedBlock(writer);
  }

  private bodyAnnotations(
    render: BodyRender,
    hunks: HunkLayout,
    hunkIds: ReadonlySet<string>,
  ): BodyAnnotations {
    const annotated: BodyAnnotations = { annotations: [], items: [] };
    const diffFile = hunks.file;
    for (const entry of render.placed.items) {
      const place = entry.place;
      if ((place.kind !== "line" && place.kind !== "header") || !hunkIds.has(place.hunkId)) {
        continue;
      }
      const hunk = diffFile.hunks.find((candidate) => candidate.id === place.hunkId);
      const codeLine = place.kind === "line" ? hunk?.lines[place.lineIndex] : undefined;
      const textColumn =
        BODY_INDENT.length + lineTextColumn(diffFile, codeLine, hunks.mode, hunks.innerWidth);
      annotated.items.push({ index: annotated.annotations.length, itemId: entry.item.id });
      annotated.annotations.push({
        hunkId: place.hunkId,
        place: place.kind === "header" ? "header" : { afterLine: place.lineIndex },
        lines: this.itemRows(entry.item, render.path, render.width, textColumn),
      });
    }
    for (const entry of render.notes) {
      if (!hunkIds.has(entry.hunkId)) continue;
      annotated.annotations.push({
        hunkId: entry.hunkId,
        place: "end",
        lines: [this.noteLine(entry, false, render.width)],
      });
    }
    if (!hunks.line) return annotated;
    for (const annotation of this.options.annotations?.(
      render.path,
      diffFile.hunks,
      render.width,
    ) ?? []) {
      if (!this.foldedHunks.has(annotation.hunkId)) annotated.annotations.push(annotation);
    }
    return annotated;
  }

  private bodyBlockInput(
    render: BodyRender,
    hunks: HunkLayout,
    annotations: BodyAnnotation[],
  ): BodyBlockInput {
    const styler = this.styler;
    const input: BodyBlockInput = {
      hunks: hunks.file.hunks,
      rows: hunks.rows,
      width: render.width,
      styler,
      annotations,
    };
    if (hunks.selectedHunkId !== undefined) input.markedHunkId = hunks.selectedHunkId;
    if (!hunks.line) return input;
    input.mode = hunks.mode;
    const reviewed = this.options.reviewedHunks?.();
    input.foldMarker = (hunkId) => (this.foldedHunks.has(hunkId) ? "▸" : "▾");
    input.headerSuffix = (hunkId) =>
      reviewed?.has(hunkId) && !this.foldedHunks.has(hunkId)
        ? styler.fg("toolDiffAdded", "✓ reviewed")
        : undefined;
    const at = hunks.file.hunks.findIndex((hunk) => hunk.id === hunks.selectedHunkId);
    const hunk = hunks.file.hunks[at];
    if (hunk)
      input.inverted = new Map([[hunk.id, this.invertedRows(hunk, hunks.rows[at], hunks.mode)]]);
    return input;
  }

  private markItemStops(
    path: string,
    block: RenderedBodyBlock,
    annotated: BodyAnnotations,
    blockStops: Array<CursorRow | undefined>,
  ): number | undefined {
    let selectedItemRow: number | undefined;
    for (const { index, itemId } of annotated.items) {
      const start = block.annotationRows[index] ?? -1;
      const count = annotated.annotations[index]?.lines.length ?? 0;
      if (start < 0) continue;
      if (this.selectedItem === itemId && this.selectedPath === path) selectedItemRow = start;
      for (let row = start; row < start + count; row += 1) blockStops[row] = { path, itemId };
    }
    return selectedItemRow;
  }

  private writeHunks(
    render: BodyRender,
    hunks: readonly DiffHunk[],
    block: RenderedBodyBlock,
    blockStops: ReadonlyArray<CursorRow | undefined>,
  ): number[] {
    const writer = render.writer;
    const placedRows = Array.from({ length: block.lines.length }, () => -1);
    hunks.forEach((hunk, hunkIndex) => {
      this.writeGap(render, hunkIndex);
      const start = block.hunkStart.get(hunk.id) ?? block.lines.length;
      const next = hunks[hunkIndex + 1];
      const end = next ? (block.hunkStart.get(next.id) ?? block.lines.length) : block.lines.length;
      if (start < end) {
        writer.hunkSpans.push({
          hunkId: hunk.id,
          start: writer.out.length,
          end: writer.out.length + end - start,
        });
      }
      for (let row = start; row < end; row += 1) {
        placedRows[row] = writer.out.length;
        writeRow(writer, block.lines[row] ?? "", blockStops[row]);
      }
    });
    return placedRows;
  }

  private anchorSelection(
    writer: BodyWriter,
    placed: PlacedBlock,
    selectedItemRow: number | undefined,
    hunks: HunkLayout,
  ): void {
    if (writer.anchor === undefined && selectedItemRow !== undefined) {
      writer.anchor = placedAnchor(placed, selectedItemRow);
    }
    const hunkId = hunks.selectedHunkId;
    if (writer.anchor !== undefined || hunkId === undefined) return;
    const onLine = hunks.line && this.cursorLine !== undefined && !this.foldedHunks.has(hunkId);
    if (!onLine) {
      writer.anchor = placedAnchor(placed, placed.block.hunkStart.get(hunkId));
      return;
    }
    const lineIndex = this.cursorLine ?? 0;
    const span = placed.block.rowSpanOfLine(hunkId, lineIndex);
    if (!span) {
      writer.anchor = placedAnchor(placed, placed.block.rowOfLine(hunkId, lineIndex));
      return;
    }
    writer.anchor = placedAnchor(placed, span.start);
    const endAt = placedAnchor(placed, span.end - 1);
    if (endAt !== undefined) writer.anchorEnd = endAt + 1;
  }

  protected pushExcerpt(
    file: FileSummary,
    group: ExcerptGroup,
    members: readonly PlacedItem[],
    width: number,
    push: (row: string) => void,
    pushItem: (entry: PlacedItem, textColumn?: number) => void,
  ): void {
    const styler = this.styler;
    const excerpt = this.excerptFor(file, group);
    if (excerpt?.kind !== "lines" || excerpt.lines.length === 0) {
      if (excerpt?.kind === "unavailable") {
        push(excerptHeader(group, width, styler, excerpt.reason));
      }
      for (const entry of members) pushItem(entry);
      return;
    }
    push(excerptHeader(group, width, styler));
    const last = excerpt.from + excerpt.lines.length - 1;
    const numberWidth = String(last).length;
    excerpt.lines.forEach((text, offset) => {
      const number = excerpt.from + offset;
      push(excerptLine(number, text, numberWidth, width, styler));
      const textColumn = BODY_INDENT.length + numberWidth + 3 + leadingColumns(text, 1);
      for (const entry of members) if (entry.line === number) pushItem(entry, textColumn);
    });
    for (const entry of members) if ((entry.line ?? 0) > last) pushItem(entry);
  }

  protected excerptFor(file: FileSummary, group: ExcerptGroup): FileExcerpt | undefined {
    const store = this.store;
    if (!store.loadContext || !this.canShowContents(file) || this.state.kind !== "ready") {
      return undefined;
    }
    const key = JSON.stringify([file.path, group.from, group.to]);
    const known = this.excerpts.get(key);
    if (known === "loading") return undefined;
    if (known) return known;
    this.excerpts.set(key, "loading");
    const revision = this.state.snapshot.revision;
    const path = file.path;
    const accept = (excerpt: FileExcerpt, at: number) => {
      if (this.disposed || this.excerpts.get(key) !== "loading") return;
      const current = this.state.kind === "ready" ? this.state.snapshot.revision : undefined;
      if (at !== revision || current !== revision) return;
      this.excerpts.set(key, excerpt);
      this.dropCachedBlocks(path);
      this.actions.requestRender();
    };
    void store
      .loadContext(path, group.from, group.to)
      .then(
        (result) => {
          accept(result.excerpt, result.revision);
        },
        (cause: unknown) => {
          accept(
            {
              kind: "unavailable",
              reason: errorMessage(cause),
            },
            revision,
          );
        },
      )
      .catch((cause: unknown) => {
        this.bodyFailed(path, cause);
      });
    return undefined;
  }

  protected hunksRendered(
    path: string,
    raw: DiffFile,
    innerWidth: number,
    layout: BodyLayout | undefined,
    mode: "unified" | "split",
  ): RenderedHunks {
    const wrap = layout?.wrap ?? this.wrapMode();
    const effectiveLayout =
      layout ??
      (wrap === "soft-wrap"
        ? { mode, wrap, fold: () => false, foldReason: () => undefined }
        : undefined);
    const key = `${innerWidth}\u0000${layout ? mode : "plain"}\u0000${wrap}`;
    const kept = this.renderedHunks.get(path);
    if (kept?.raw === raw && kept.key === key) return kept;
    const expand = layout ? this.options.expandContext : undefined;
    const file = terminalSafeFile(
      expand ? { ...raw, hunks: raw.hunks.map((hunk) => expand(hunk)) } : raw,
    );
    const budget = this.lastRenderBudget;
    const cutShort = () => (budget?.fallbacks ?? 0) + (budget?.highlightSkipped ?? 0);
    const before = cutShort();
    const rows =
      this.renderFileBody === renderUnifiedBody
        ? renderUnifiedHunks(file, innerWidth, this.styler, effectiveLayout)
        : renderHunkRows(
            file,
            (part) => this.renderFileBody(part, innerWidth, this.styler, effectiveLayout),
            (hunk) =>
              layout?.fold(hunk.id)
                ? 1
                : 1 + (mode === "split" ? splitRowCount(hunk) : hunk.lines.length),
          );
    const rendered: RenderedHunks = { raw, key, file, rows };
    if (cutShort() === before) this.renderedHunks.set(path, rendered);
    else this.renderedHunks.delete(path);
    return rendered;
  }

  protected layout(): BodyLayout {
    return {
      mode: this.options.mode?.() ?? "unified",
      wrap: this.wrapMode(),
      fold: (hunkId) => this.foldedHunks.has(hunkId),
      foldReason: (hunkId) => this.options.foldReason?.(hunkId) ?? "folded",
    };
  }

  protected invertedRows(
    hunk: DiffHunk,
    part: HunkRows | undefined,
    mode: "unified" | "split",
  ): Set<number> {
    const rows = new Set<number>();
    const cursor = this.lineCursor();
    if (cursor && part && !this.foldedHunks.has(hunk.id)) {
      for (const index of selectedLineIndexes(hunk, cursor)) {
        addSpanRows(rows, hunkLineRowSpan(part, hunk, index, mode));
      }
    }
    if (rows.size === 0) rows.add(0);
    return rows;
  }

  protected dropCachedBlocks(path: string): void {
    this.renderedHunks.delete(path);
    this.layouts.delete(path);
    for (const key of this.cache.keys()) {
      if (key.split("\u0000")[2] === path) this.cache.delete(key);
    }
  }

  protected ensureBody(path: string): void {
    if (this.state.kind !== "ready") return;
    const file = this.state.snapshot.files.find((entry) => entry.path === path);
    if (file && !this.canShowContents(file)) return;
    const revision = this.state.snapshot.revision;
    if (this.bodies.get(path)?.revision === revision) return;
    if (this.requested.get(path) === revision) return;
    const held = this.store.peekFile?.(path);
    if (held?.revision === revision) {
      this.acceptBody(path, revision, held);
      return;
    }
    this.requested.set(path, revision);
    void this.store
      .loadFile(path)
      .then(
        (result) => {
          this.acceptBody(path, revision, result);
        },
        (cause: unknown) => {
          this.acceptBody(path, revision, {
            revision,
            body: {
              kind: "unreadable",
              reason: errorMessage(cause),
            },
          });
        },
      )
      .catch((cause: unknown) => {
        this.bodyFailed(path, cause);
      });
  }

  protected bodyFailed(path: string, error: RuntimeValue): void {
    if (this.disposed) return;
    const detail = errorMessage(error);
    this.setMessage(`Cannot show ${path}: ${detail}`, "error");
    try {
      this.actions.requestRender();
    } catch {}
  }

  protected acceptBody(path: string, requestedAt: number, result: LoadedBody): void {
    if (this.disposed) return;
    if (this.requested.get(path) === requestedAt) this.requested.delete(path);
    if (!this.expanded.has(path)) return;
    const revision = this.state.kind === "ready" ? this.state.snapshot.revision : undefined;
    if (result.revision !== revision) return;
    this.bodies.set(path, result);
    const hunks = result.body.kind === "text" ? result.body.file.hunks : [];
    this.dropMissingSelectedHunk(path, hunks);
    this.enterPendingHunk(path, hunks);
    this.fitCursorToBody(path);
    const target = this.pendingLine;
    if (target?.path === path) {
      this.pendingLine = undefined;
      this.goTo(target);
    }
    this.layouts.delete(path);
    this.selectPendingItem(path);
    this.dropCachedBlocks(path);
    this.keepSelectionVisible();
    this.actions.requestRender();
  }

  private dropMissingSelectedHunk(path: string, hunks: readonly DiffHunk[]): void {
    if (
      this.selectedHunk?.path === path &&
      !hunks.some((hunk) => hunk.id === this.selectedHunk?.hunkId)
    ) {
      this.selectedHunk = undefined;
    }
  }

  private enterPendingHunk(path: string, hunks: readonly DiffHunk[]): void {
    const pending = this.pendingHunk;
    if (pending?.path !== path) return;
    this.pendingHunk = undefined;
    const hunk = pending.direction > 0 ? hunks[0] : hunks.at(-1);
    if (hunk && this.selectedPath === path) this.enterHunk(path, hunk);
  }

  private fitCursorToBody(path: string): void {
    if (!this.selectedHunk) {
      this.clearLine();
      return;
    }
    if (this.selectedHunk.path !== path || this.cursorLine === undefined) return;
    const shown = this.currentDisplayHunk()?.hunk.lines.length ?? 0;
    this.cursorLine = Math.max(0, Math.min(this.cursorLine, shown - 1));
    if (this.anchorLine !== undefined && this.anchorLine >= shown) this.anchorLine = undefined;
  }

  private selectPendingItem(path: string): void {
    const item = this.pendingItem;
    if (item?.path !== path) return;
    this.pendingItem = undefined;
    if (this.selectedPath === path && this.hasItemStop(path, item.itemId)) {
      this.setCursor({ path, itemId: item.itemId });
    }
  }

  visibleHunks(file: FileSummary): readonly DiffHunk[] | undefined {
    if (!this.canShowContents(file)) return [];
    const loaded = this.bodies.get(file.path);
    if (!loaded) return undefined;
    return loaded.body.kind === "text" ? loaded.body.file.hunks : [];
  }

  currentHunk(): { file: FileSummary; hunk: DiffHunk } | undefined {
    const file = this.selectedFile();
    const selection = this.selectedHunk;
    if (!file || !selection || selection.path !== file.path) return undefined;
    const hunk = this.visibleHunks(file)?.find((entry) => entry.id === selection.hunkId);
    return hunk ? { file, hunk } : undefined;
  }

  loadedHunks(path: string): readonly DiffHunk[] | undefined {
    const loaded = this.bodies.get(path);
    if (!loaded) return undefined;
    return loaded.body.kind === "text" ? loaded.body.file.hunks : [];
  }

  statusOf(note: DiffNote) {
    const listed = this.files().some((file) => file.path === note.path);
    return noteStatus(note, listed, this.loadedHunks(note.path));
  }
}
