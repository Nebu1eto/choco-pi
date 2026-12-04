import { truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { DiffSnapshot } from "../git/model.ts";
import { sanitizeTerminalText as safe } from "../terminal-text.ts";
import { reviewLabels, reviewLine } from "../findings.ts";
import { HEADER_BOX_CHROME, HEADER_BOX_MIN_WIDTH, themedHeaderBox } from "./header-box.ts";
import { plural } from "./rows.ts";
import { baselineText, sourceLabel } from "./source-text.ts";
import { TONE_COLORS, ChangesViewState } from "./changes-view-state.ts";

type HeaderLine = { text: string; wrap: boolean };

function unwrapped(text: string): HeaderLine {
  return { text, wrap: false };
}

function wrapping(text: string): HeaderLine {
  return { text, wrap: true };
}

function cutLine(line: string, inner: number): string {
  return truncateToWidth(line, inner, "…");
}

function wrapLine(line: string, inner: number): string[] {
  return wrapTextWithAnsi(line, inner).map((part) => cutLine(part, inner));
}

function noteInputPrompt(path: string, range: string): string {
  return `Note on ${safe(path)} ${safe(range)} (⏎ save, esc cancel):`;
}

export abstract class ChangesViewHeader extends ChangesViewState {
  renderHeader(width: number, focused: boolean): string[] {
    if (!this.options.boxedHeader || width < HEADER_BOX_MIN_WIDTH) {
      return this.plainHeader(width, focused);
    }
    return this.boxedHeader(width, focused);
  }

  protected boxedHeader(width: number, focused: boolean): string[] {
    const styler = this.styler;
    const inner = Math.max(1, width - HEADER_BOX_CHROME);
    const ready = this.state.kind === "ready" ? this.state : undefined;
    const source = ready ? ready.snapshot.source : this.source;
    const branch = ready ? ready.snapshot.branch : null;
    const dot = styler.fg("muted", " · ");
    const topLeft = [styler.bold(this.title), styler.fg("muted", sourceLabel(source))];
    if (ready?.refreshing) topLeft.push(styler.fg("dim", "refreshing…"));
    const totals = ready ? this.totalCells(ready.snapshot) : [];
    const rows = [...this.boxedStateRows(inner), ...this.boxedNoticeRows(inner)];
    const review = reviewLabels(this.recorded).map((label) =>
      styler.fg(TONE_COLORS[label.tone], safe(label.text)),
    );
    const box = {
      width,
      lines: rows,
      topLeft: topLeft.join(dot),
      topRight: totals,
      bottomLeft: review.join(dot),
      bottomRight: [
        focused && !this.helpOpen ? styler.fg("dim", "? help") : "",
        branch ? styler.fg("accent", safe(branch)) : "",
      ],
      focused,
    };
    let drawn: string[] | undefined;
    try {
      drawn = this.headerBox?.(box);
    } catch {
      drawn = undefined;
    }
    return (drawn ?? themedHeaderBox(box, styler)).map((line) => truncateToWidth(line, width, ""));
  }

  private boxedStateRows(inner: number): string[] {
    const styler = this.styler;
    const state = this.state;
    if (state.kind === "idle") return [cutLine(styler.fg("dim", "Loading…"), inner)];
    if (state.kind === "not-a-repository") {
      return [cutLine(styler.fg("warning", "Not a git repository"), inner)];
    }
    if (state.kind === "error") {
      return wrapLine(styler.fg("error", `Error: ${safe(state.message)}`), inner);
    }
    const baseline = baselineText(state.snapshot);
    return baseline === undefined ? [] : [cutLine(styler.fg("dim", baseline), inner)];
  }

  private boxedNoticeRows(inner: number): string[] {
    const styler = this.styler;
    const rows: string[] = [];
    if (this.message)
      rows.push(...wrapLine(styler.fg(this.message.color, this.message.text), inner));
    const target = this.noteInput;
    if (target) {
      rows.push(cutLine(styler.fg("accent", noteInputPrompt(target.path, target.range)), inner));
      rows.push(...target.input.render(inner).map((line) => cutLine(line, inner)));
    }
    if (this.helpOpen) {
      for (const line of this.helpLines) rows.push(...wrapLine(styler.fg("muted", line), inner));
    }
    return rows;
  }

  protected totalCells(snapshot: DiffSnapshot): string[] {
    const styler = this.styler;
    const { files, additions, deletions } = snapshot.totals;
    const noteCount = this.notes?.notes.length ?? 0;
    const commentCount = this.comments.length;
    return [
      plural(files, "file"),
      `${styler.fg("toolDiffAdded", `+${additions}`)} ${styler.fg("toolDiffRemoved", `-${deletions}`)}`,
      noteCount > 0 ? styler.fg("accent", plural(noteCount, "note")) : "",
      commentCount > 0 ? styler.fg("accent", plural(commentCount, "comment")) : "",
    ].filter((cell) => cell.length > 0);
  }

  protected plainHeader(width: number, focused: boolean): string[] {
    const lines: HeaderLine[] = [
      unwrapped(this.plainTitle()),
      ...this.plainStateLines(),
      ...this.plainReviewLines(),
      ...this.plainNoteInputLines(width),
      ...this.plainFooterLines(width, focused),
    ];
    const columns = Math.max(1, width);
    return lines.flatMap((line) =>
      line.wrap
        ? wrapTextWithAnsi(line.text, columns).map((part) => truncateToWidth(part, width, "…"))
        : [truncateToWidth(line.text, width, "…")],
    );
  }

  private plainTitle(): string {
    const styler = this.styler;
    const source = this.state.kind === "ready" ? this.state.snapshot.source : this.source;
    const branch =
      this.state.kind === "ready" && this.state.snapshot.branch
        ? styler.fg("dim", ` on ${safe(this.state.snapshot.branch)}`)
        : "";
    return `${styler.bold(this.title)} ${styler.fg("muted", sourceLabel(source))}${branch}`;
  }

  private plainStateLines(): HeaderLine[] {
    const styler = this.styler;
    const state = this.state;
    if (state.kind === "idle") return [unwrapped(styler.fg("dim", "Loading…"))];
    if (state.kind === "not-a-repository") {
      return [unwrapped(styler.fg("warning", "Not a git repository"))];
    }
    if (state.kind === "error") {
      return [wrapping(styler.fg("error", `Error: ${safe(state.message)}`))];
    }
    return this.plainSnapshotLines(state.snapshot, state.refreshing);
  }

  private plainSnapshotLines(snapshot: DiffSnapshot, refreshing: boolean): HeaderLine[] {
    const styler = this.styler;
    const lines: HeaderLine[] = [];
    const baseline = baselineText(snapshot);
    if (baseline !== undefined) lines.push(unwrapped(styler.fg("dim", baseline)));
    const refreshNote = refreshing ? styler.fg("dim", " · refreshing…") : "";
    const { files, additions, deletions } = snapshot.totals;
    const noteCount = this.notes?.notes.length ?? 0;
    const notes = noteCount > 0 ? styler.fg("accent", ` · ${plural(noteCount, "note")}`) : "";
    lines.push(
      unwrapped(
        `${plural(files, "file")} ${styler.fg("toolDiffAdded", `+${additions}`)} ${styler.fg("toolDiffRemoved", `-${deletions}`)}${notes}${refreshNote}`,
      ),
    );
    return lines;
  }

  private plainReviewLines(): HeaderLine[] {
    const styler = this.styler;
    const lines: HeaderLine[] = [];
    const reviewText = reviewLine(this.recorded);
    if (reviewText !== undefined) {
      const troubled =
        this.recorded.malformed > 0 ||
        this.recorded.errors.length > 0 ||
        this.recorded.tasks.some((task) => task.review?.kind === "unrecorded");
      lines.push(wrapping(styler.fg(troubled ? "warning" : "muted", safe(reviewText))));
    }
    if (this.message) lines.push(wrapping(styler.fg(this.message.color, this.message.text)));
    return lines;
  }

  private plainNoteInputLines(width: number): HeaderLine[] {
    const target = this.noteInput;
    if (!target) return [];
    return [
      unwrapped(this.styler.fg("accent", noteInputPrompt(target.path, target.range))),
      ...target.input.render(Math.max(1, width)).map(unwrapped),
    ];
  }

  private plainFooterLines(width: number, focused: boolean): HeaderLine[] {
    const styler = this.styler;
    const lines: HeaderLine[] = [];
    if (this.helpOpen)
      lines.push(...this.helpLines.map((line) => wrapping(styler.fg("muted", line))));
    else if (focused) lines.push(unwrapped(styler.fg("dim", this.keyHint)));
    lines.push(unwrapped(styler.fg("borderMuted", "─".repeat(Math.max(0, width)))));
    return lines;
  }
}
