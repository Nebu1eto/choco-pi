import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { RecordedFinding } from "../findings.ts";
import { MAX_EXCERPT_LINES } from "../git/model.ts";
import { sanitizeTerminalText as safe } from "../terminal-text.ts";
import type { DiffFile, DiffHunk, DiffSide } from "../types.ts";
import { BODY_INDENT } from "./body-block.ts";
import type { ItemPlace } from "./line-cursor.ts";
import type { PaneColor, PaneStyler } from "./rows.ts";

export const EXCERPT_RADIUS = 2;

export type CommentPlacement =
  | { status: "placed"; hunkId: string; side: DiffSide; line: number; startLine: number }
  | { status: "outdated"; message: string };

export type PaneComment = {
  id: string;
  path: string;
  side: DiffSide;
  line: number;
  startLine?: number;
  body: string;
  label: string;
  locate(file: DiffFile): CommentPlacement;
};

export type ViewItem =
  | { kind: "finding"; id: string; finding: RecordedFinding }
  | {
      kind: "comment";
      id: string;
      comment: PaneComment;
      outdated?: string;
      placedRange?: { start: number; end: number };
    };

export type PlacedItem = {
  item: ViewItem;
  place: ItemPlace;
  line?: number;
};

export type ExcerptGroup = { hunkIndex: number; from: number; to: number };

export type FileItems = {
  items: PlacedItem[];
  groups: ExcerptGroup[];
  groupOf: ReadonlyMap<string, ExcerptGroup>;
};

export const EMPTY_FILE_ITEMS: FileItems = { items: [], groups: [], groupOf: new Map() };

export function findingItemId(finding: Pick<RecordedFinding, "workTask" | "id">): string {
  return `finding:${finding.workTask}/${finding.id}`;
}

export function commentItemId(comment: Pick<PaneComment, "id">): string {
  return `comment:${comment.id}`;
}

export function hunkContains(hunk: DiffHunk, line: number): boolean {
  return hunk.newLines > 0 && line >= hunk.newStart && line <= hunk.newStart + hunk.newLines - 1;
}

function hunkEnd(hunk: DiffHunk): number {
  return hunk.newLines > 0 ? hunk.newStart + hunk.newLines - 1 : hunk.newStart;
}

function insertionLine(hunk: DiffHunk, target: number): number | undefined {
  let index: number | undefined;
  hunk.lines.forEach((line, lineIndex) => {
    if (line.newLine !== undefined && line.newLine <= target) index = lineIndex;
  });
  return index;
}

function commentLineIndex(hunk: DiffHunk, side: DiffSide, line: number): number {
  return hunk.lines.findIndex((entry) =>
    side === "LEFT"
      ? entry.kind !== "add" && entry.oldLine === line
      : entry.kind !== "del" && entry.newLine === line,
  );
}

function findingSpan(finding: RecordedFinding): { start: number; end: number } | undefined {
  const start = finding.startLine;
  if (start === undefined) return undefined;
  const end = finding.endLine;
  return { start, end: end !== undefined && end >= start ? end : start };
}

type Draft = PlacedItem & { start?: number };

function placeInHunk(hunkId: string, lineIndex: number | undefined): ItemPlace {
  return lineIndex === undefined ? { kind: "header", hunkId } : { kind: "line", hunkId, lineIndex };
}

function findingDraft(
  finding: RecordedFinding,
  file: DiffFile | undefined,
  hunks: readonly DiffHunk[],
): Draft {
  const item: ViewItem = { kind: "finding", id: findingItemId(finding), finding };
  const span = findingSpan(finding);
  if (!file) {
    const draft: Draft = { item, place: { kind: "end" } };
    if (span) draft.start = span.start;
    return draft;
  }
  if (!span) return { item, place: { kind: "before", hunkIndex: 0 } };
  const hunk = hunks.find((entry) => hunkContains(entry, span.start));
  if (hunk) return { item, place: placeInHunk(hunk.id, insertionLine(hunk, span.end)) };
  const next = hunks.findIndex((entry) => entry.newStart > span.start);
  return {
    item,
    place: { kind: "before", hunkIndex: next < 0 ? hunks.length : next },
    line: span.end,
    start: span.start,
  };
}

function locateComment(comment: PaneComment, file: DiffFile): CommentPlacement {
  try {
    return comment.locate(file);
  } catch (error) {
    return {
      status: "outdated",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

function commentDraft(
  comment: PaneComment,
  file: DiffFile | undefined,
  hunks: readonly DiffHunk[],
  hunkIndex: ReadonlyMap<string, number>,
): Draft {
  const id = commentItemId(comment);
  if (!file) {
    return { item: { kind: "comment", id, comment }, place: { kind: "end" }, start: comment.line };
  }
  const placement = locateComment(comment, file);
  const hunk =
    placement.status === "placed" ? hunks[hunkIndex.get(placement.hunkId) ?? -1] : undefined;
  if (placement.status !== "placed" || !hunk) {
    const message =
      placement.status === "outdated" ? placement.message : "Its hunk is not in this diff.";
    return {
      item: { kind: "comment", id, comment, outdated: message },
      place: { kind: "end" },
      start: comment.line,
    };
  }
  const lineIndex = commentLineIndex(hunk, placement.side, placement.line);
  return {
    item: {
      kind: "comment",
      id,
      comment,
      placedRange: { start: placement.startLine, end: placement.line },
    },
    place: placeInHunk(hunk.id, lineIndex < 0 ? undefined : lineIndex),
  };
}

export function placeItems(
  findings: readonly RecordedFinding[],
  comments: readonly PaneComment[],
  file: DiffFile | undefined,
): FileItems {
  const hunks = file?.hunks ?? [];
  const hunkIndex = new Map(hunks.map((hunk, index) => [hunk.id, index]));
  const drafts: Draft[] = [
    ...findings.map((finding) => findingDraft(finding, file, hunks)),
    ...comments.map((comment) => commentDraft(comment, file, hunks, hunkIndex)),
  ];
  return arrange(drafts, hunks);
}

function arrange(drafts: Draft[], hunks: readonly DiffHunk[]): FileItems {
  const groups: ExcerptGroup[] = [];
  const groupOf = new Map<string, ExcerptGroup>();
  const between = drafts
    .filter((draft) => draft.place.kind === "before" && draft.start !== undefined)
    .sort((left, right) => (left.start ?? 0) - (right.start ?? 0));
  let current: ExcerptGroup | undefined;
  for (const draft of between) {
    if (draft.place.kind !== "before") continue;
    const at = draft.place.hunkIndex;
    const start = draft.start ?? 1;
    const end = draft.line ?? start;
    const previous = hunks[at - 1];
    const next = hunks[at];
    const low = previous ? hunkEnd(previous) + 1 : 1;
    const high = next ? next.newStart - (next.newLines > 0 ? 1 : 0) : Number.MAX_SAFE_INTEGER;
    let from = Math.max(low, start - EXCERPT_RADIUS);
    if (current?.hunkIndex === at && from <= current.to + 1) {
      const to = Math.min(high, Math.max(current.to, end + EXCERPT_RADIUS));
      if (to - current.from + 1 <= MAX_EXCERPT_LINES) {
        current.to = to;
        groupOf.set(draft.item.id, current);
        continue;
      }
      from = Math.max(from, current.to + 1);
    }
    const to = Math.min(high, end + EXCERPT_RADIUS, from + MAX_EXCERPT_LINES - 1);
    current = { hunkIndex: at, from, to: Math.max(from, to) };
    groups.push(current);
    groupOf.set(draft.item.id, current);
  }
  for (const draft of drafts) {
    const group = groupOf.get(draft.item.id);
    if (group && draft.line !== undefined)
      draft.line = Math.max(group.from, Math.min(draft.line, group.to));
  }
  const indexOf = new Map(hunks.map((hunk, index) => [hunk.id, index]));
  const key = (draft: Draft): [number, number, number] => {
    const place = draft.place;
    switch (place.kind) {
      case "before": {
        const group = groupOf.get(draft.item.id);
        return [2 * place.hunkIndex, group ? group.from : -1, draft.line ?? -1];
      }
      case "header":
        return [2 * (indexOf.get(place.hunkId) ?? hunks.length) + 1, -1, -1];
      case "line":
        return [2 * (indexOf.get(place.hunkId) ?? hunks.length) + 1, place.lineIndex, 0];
      case "end":
      default:
        return [2 * hunks.length + 3, draft.start ?? 0, 0];
    }
  };
  const keyed = drafts.map((draft) => ({ draft, key: key(draft) }));
  keyed.sort((left, right) => {
    for (let index = 0; index < 3; index += 1) {
      const difference = (left.key[index] ?? 0) - (right.key[index] ?? 0);
      if (difference !== 0) return difference;
    }
    return 0;
  });
  const items = keyed.map(({ draft }) => {
    const placed: PlacedItem = { item: draft.item, place: draft.place };
    if (draft.line !== undefined && groupOf.has(draft.item.id)) placed.line = draft.line;
    return placed;
  });
  return { items, groups, groupOf };
}

export type ItemDrawing = {
  open: boolean;
  selected: boolean;
  width: number;
  styler: PaneStyler;
  mayBeOutdated?: boolean;
  verdict?: string;
  textColumn?: number;
};

export const ITEM_MIN_TEXT_COLUMNS = 40;

export function itemTextColumn(column: number, width: number): number {
  return Math.max(BODY_INDENT.length, Math.min(column, width - ITEM_MIN_TEXT_COLUMNS));
}

function rangeText(start: number | undefined, end: number | undefined): string {
  if (start === undefined) return "";
  return end !== undefined && end !== start ? `L${start}-${end}` : `L${start}`;
}

export function severityColor(finding: RecordedFinding): PaneColor {
  if (finding.class === "candidate") return "muted";
  if (finding.severity === "critical" || finding.severity === "high") return "error";
  if (finding.severity === "medium") return "warning";
  return "muted";
}

function paragraph(
  text: string,
  width: number,
  indent: string,
  paint: (text: string) => string,
): string[] {
  const room = Math.max(1, width - visibleWidth(indent));
  return text
    .split("\n")
    .flatMap((line) => wrapTextWithAnsi(safe(line), room))
    .map((line) => `${indent}${paint(line)}`);
}

type ItemFrame = { marker: string; detailIndent: string };

type ItemText = { first: string; rest: string[] };

function findingDetails(
  finding: RecordedFinding,
  drawing: ItemDrawing,
  detailIndent: string,
): string[] {
  const { styler, width } = drawing;
  const muted = (text: string) => styler.fg("muted", text);
  const rest = paragraph(finding.invariant, width, detailIndent, (text) => styler.fg("text", text));
  if (finding.reproduction.trim().length > 0) {
    rest.push(...paragraph(`Reproduction: ${finding.reproduction}`, width, detailIndent, muted));
  }
  if (finding.angle !== undefined && finding.angle.trim().length > 0) {
    rest.push(...paragraph(`Angle: ${finding.angle}`, width, detailIndent, muted));
  }
  const verdict = [
    drawing.verdict === undefined ? "" : `verdict ${drawing.verdict}`,
    finding.outcome === undefined ? "" : `outcome ${finding.outcome}`,
    `evidence ${finding.evidence}`,
  ].filter((part) => part.length > 0);
  rest.push(...paragraph(`Review: ${verdict.join(" · ")}`, width, detailIndent, muted));
  rest.push(
    ...paragraph(`Work task: ${finding.workTask} (${finding.agentId})`, width, detailIndent, muted),
  );
  if (drawing.mayBeOutdated) {
    rest.push(
      ...paragraph(
        "May be outdated: the file changed after the review.",
        width,
        detailIndent,
        (text) => styler.fg("warning", text),
      ),
    );
  }
  return rest;
}

function findingText(finding: RecordedFinding, drawing: ItemDrawing, frame: ItemFrame): ItemText {
  const { styler } = drawing;
  const color = severityColor(finding);
  if (!drawing.open) {
    const claim = finding.invariant.split("\n")[0] ?? "";
    const first = styler.fg(
      color,
      safe(`${frame.marker} ⚑ ${finding.severity} ${finding.workTask}: ${claim}`),
    );
    return { first, rest: [] };
  }
  const range = rangeText(finding.startLine, finding.endLine);
  const outcome = finding.outcome ? ` [${finding.outcome}]` : "";
  const outdated = drawing.mayBeOutdated ? " (may be outdated)" : "";
  const first = styler.fg(
    color,
    safe(
      `${frame.marker} ⚑ ${finding.severity} ${finding.class} ${finding.id}${range ? ` ${range}` : ""}${outcome}${outdated}`,
    ),
  );
  return { first, rest: findingDetails(finding, drawing, frame.detailIndent) };
}

function commentText(
  item: Extract<ViewItem, { kind: "comment" }>,
  drawing: ItemDrawing,
  frame: ItemFrame,
): ItemText {
  const { styler, width } = drawing;
  const comment = item.comment;
  const color: PaneColor = item.outdated === undefined ? "accent" : "dim";
  const range = item.placedRange
    ? rangeText(item.placedRange.start, item.placedRange.end)
    : rangeText(comment.startLine ?? comment.line, comment.line);
  const state = item.outdated === undefined ? "" : " (outdated)";
  if (!drawing.open) {
    const text = comment.body.split("\n")[0] ?? "";
    return {
      first: styler.fg(color, safe(`${frame.marker} ● ${range}${state} ${text}`)),
      rest: [],
    };
  }
  const first = styler.fg(color, safe(`${frame.marker} ● ${range}${state} · ${comment.label}`));
  const dim = (text: string) => styler.fg("dim", text);
  const body = item.outdated === undefined ? (text: string) => styler.fg("muted", text) : dim;
  const rest = paragraph(comment.body, width, frame.detailIndent, body);
  if (item.outdated !== undefined) {
    rest.push(...paragraph(`Outdated: ${item.outdated}`, width, frame.detailIndent, dim));
  }
  return { first, rest };
}

export function itemLines(item: ViewItem, drawing: ItemDrawing): string[] {
  const { styler, width } = drawing;
  const pad = " ".repeat(
    itemTextColumn(drawing.textColumn ?? BODY_INDENT.length, width) - BODY_INDENT.length,
  );
  const frame: ItemFrame = {
    marker: drawing.open ? "▾" : "▸",
    detailIndent: `${pad}${BODY_INDENT}    `,
  };
  const { first, rest } =
    item.kind === "finding"
      ? findingText(item.finding, drawing, frame)
      : commentText(item, drawing, frame);
  const lead = drawing.selected ? styler.fg("accent", "▶ ") : BODY_INDENT;
  const head = truncateToWidth(`${lead}${first}`, Math.max(1, width - pad.length), "…");
  return [
    `${pad}${drawing.selected ? styler.inverse(head) : head}`,
    ...rest.map((line) => truncateToWidth(line, width, "…")),
  ];
}

export function excerptLine(
  number: number,
  text: string,
  numberWidth: number,
  width: number,
  styler: PaneStyler,
): string {
  const gutter = styler.fg("dim", `${String(number).padStart(numberWidth)} ┆ `);
  return truncateToWidth(
    `${BODY_INDENT}${gutter}${styler.fg("toolDiffContext", safe(text))}`,
    width,
    "…",
  );
}

export function excerptHeader(
  group: ExcerptGroup,
  width: number,
  styler: PaneStyler,
  note = "",
): string {
  const label = `┄ L${group.from}-${group.to} as the file is now${note ? `: ${safe(note)}` : ""}`;
  return truncateToWidth(`${BODY_INDENT}${styler.fg("dim", label)}`, width, "…");
}
