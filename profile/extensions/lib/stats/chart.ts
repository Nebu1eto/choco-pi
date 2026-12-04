import { visibleWidth } from "@earendil-works/pi-tui";
import { formatTokens } from "../session-usage.ts";

export type ChartSeries = {
  values: readonly (number | undefined)[];
  paint: (text: string) => string;
  weight?: "light" | "heavy";
};

const HEAVY = new Map([
  ["─", "━"],
  ["│", "┃"],
  ["╭", "┏"],
  ["╮", "┓"],
  ["╰", "┗"],
  ["╯", "┛"],
]);

function crossing(verticalHeavy: boolean, horizontalHeavy: boolean): string {
  if (verticalHeavy && horizontalHeavy) return "╋";
  if (verticalHeavy) return "╂";
  if (horizontalHeavy) return "┿";
  return "┼";
}

export type ChartOptions = {
  rows: number;
  width: number;
  gutter: number;
  ticks: readonly string[];
  dim: (text: string) => string;
};

export function axisLevels(rows: number): number[] {
  if (rows <= 1) return [0];
  const top = rows - 1;
  const step = top % 2 === 0 && top >= 4 ? 2 : 1;
  const out: number[] = [];
  for (let level = top; level >= 0; level -= step) out.push(level);
  return out;
}

export function columnWidths(samples: number, plotWidth: number): number[] {
  const base = Math.max(1, Math.floor(plotWidth / samples));
  const spare = Math.max(0, plotWidth - base * samples);
  return Array.from({ length: samples }, (_, index) => base + (index >= samples - spare ? 1 : 0));
}

type Cell = { glyph: string; series: number; value: number; vertical: boolean; heavy: boolean };

type Grid = Array<Array<Cell | undefined>>;

type ChartLayout = {
  rows: number;
  plotWidth: number;
  samples: number;
  widths: readonly number[];
  starts: readonly number[];
  peak: number;
};

type Pen = { grid: Grid; layout: ChartLayout; series: number; heavy: boolean };

type Step = { fromLevel: number; toLevel: number; previous: number; value: number };

type Column = { start: number; width: number };

function columnStarts(widths: readonly number[]): number[] {
  const starts: number[] = [];
  let at = 0;
  for (const w of widths) {
    starts.push(at);
    at += w;
  }
  return starts;
}

function chartLayout(series: readonly ChartSeries[], options: ChartOptions): ChartLayout {
  const samples = Math.max(...series.map((s) => s.values.length), options.ticks.length, 1);
  const plotWidth = Math.max(samples, options.width - options.gutter);
  const widths = columnWidths(samples, plotWidth);
  const peak = Math.max(
    0,
    ...series.flatMap((s) => s.values.filter((value) => value !== undefined)),
  );
  return { rows: options.rows, plotWidth, samples, widths, starts: columnStarts(widths), peak };
}

function levelOf(layout: ChartLayout, value: number): number {
  if (layout.peak <= 0) return 0;
  return Math.min(layout.rows - 1, Math.round((value / layout.peak) * (layout.rows - 1)));
}

function emptyGrid(layout: ChartLayout): Grid {
  return Array.from({ length: layout.rows }, () =>
    Array.from({ length: layout.plotWidth }, (): Cell | undefined => undefined),
  );
}

function resolveOverlap(current: Cell | undefined, next: Cell): Cell | undefined {
  if (current === undefined || current.series === next.series) return next;
  if (current.vertical && !next.vertical) return undefined;
  if (current.vertical === next.vertical) return current.value >= next.value ? undefined : next;
  if (next.glyph === "│") return { ...next, glyph: crossing(next.heavy, current.heavy) };
  if (current.heavy && !next.heavy) return undefined;
  return next;
}

function put(
  pen: Pen,
  row: number,
  column: number,
  glyph: string,
  value: number,
  vertical: boolean,
): void {
  const { rows, plotWidth } = pen.layout;
  if (row < 0 || row >= rows || column < 0 || column >= plotWidth) return;
  const line = pen.grid[row];
  if (!line) return;
  const next: Cell = { glyph, series: pen.series, value, vertical, heavy: pen.heavy };
  const resolved = resolveOverlap(line[column], next);
  if (resolved) line[column] = resolved;
}

function horizontal(pen: Pen, row: number, from: number, to: number, value: number): void {
  for (let c = from; c < to; c += 1) put(pen, row, c, "─", value, false);
}

function drawStep(pen: Pen, column: Column, step: Step): void {
  const { rows } = pen.layout;
  const fromRow = rows - 1 - step.fromLevel;
  const row = rows - 1 - step.toLevel;
  const up = step.toLevel > step.fromLevel;
  const weight = Math.max(step.previous, step.value);
  const stepAt = column.start + Math.min(pen.series, column.width - 1);
  horizontal(pen, fromRow, column.start, stepAt, step.previous);
  put(pen, fromRow, stepAt, up ? "╯" : "╮", weight, true);
  put(pen, row, stepAt, up ? "╭" : "╰", weight, true);
  const [lo, hi] = fromRow < row ? [fromRow, row] : [row, fromRow];
  for (let r = lo + 1; r < hi; r += 1) put(pen, r, stepAt, "│", weight, true);
  horizontal(pen, row, stepAt + 1, column.start + column.width, step.value);
}

function drawSeries(grid: Grid, layout: ChartLayout, entry: ChartSeries, series: number): void {
  const pen: Pen = { grid, layout, series, heavy: entry.weight === "heavy" };
  let previousLevel: number | undefined;
  for (let index = 0; index < layout.samples; index += 1) {
    const value = entry.values[index];
    if (value === undefined) {
      previousLevel = undefined;
      continue;
    }
    const level = levelOf(layout, value);
    const column: Column = { start: layout.starts[index] ?? 0, width: layout.widths[index] ?? 1 };
    if (previousLevel === undefined || previousLevel === level) {
      horizontal(pen, layout.rows - 1 - level, column.start, column.start + column.width, value);
    } else {
      const previous = entry.values[index - 1] ?? 0;
      drawStep(pen, column, { fromLevel: previousLevel, toLevel: level, previous, value });
    }
    previousLevel = level;
  }
}

function axisLabel(layout: ChartLayout, level: number): string {
  if (layout.peak > 0) {
    return formatTokens(Math.round((layout.peak * level) / Math.max(1, layout.rows - 1)));
  }
  return level === 0 ? "0" : "";
}

function paintRow(
  cells: readonly (Cell | undefined)[],
  series: readonly ChartSeries[],
  plotWidth: number,
): string {
  let body = "";
  let run = "";
  let runSeries = -1;
  const flush = (): void => {
    if (run.length === 0) return;
    const paint = runSeries >= 0 ? series[runSeries]?.paint : undefined;
    body += paint ? paint(run) : run;
    run = "";
  };
  for (let c = 0; c < plotWidth; c += 1) {
    const cell = cells[c];
    const owned = cell?.series ?? -1;
    if (owned !== runSeries) {
      flush();
      runSeries = owned;
    }
    const glyph = cell?.glyph ?? " ";
    run += cell?.heavy ? (HEAVY.get(glyph) ?? glyph) : glyph;
  }
  flush();
  return body;
}

function tickLine(labels: readonly string[], layout: ChartLayout): string {
  const { samples, plotWidth, starts } = layout;
  let ticks = "";
  const lastLabel = labels[samples - 1] ?? "";
  const reserved = lastLabel.length > 0 ? plotWidth - visibleWidth(lastLabel) - 2 : plotWidth;
  labels.forEach((label, index) => {
    if (label.length === 0 || index === samples - 1) return;
    const place = starts[index] ?? 0;
    if (place + visibleWidth(label) > reserved) return;
    if (ticks.length > 0 && place < visibleWidth(ticks) + 2) return;
    ticks = ticks.padEnd(place) + label;
  });
  if (lastLabel.length > 0) ticks = ticks.padEnd(plotWidth - visibleWidth(lastLabel)) + lastLabel;
  return ticks;
}

export function lineChart(series: readonly ChartSeries[], options: ChartOptions): string[] {
  const { rows, gutter, dim } = options;
  const layout = chartLayout(series, options);
  const grid = emptyGrid(layout);
  series.forEach((entry, s) => {
    drawSeries(grid, layout, entry, s);
  });

  const labelled = new Set(axisLevels(rows));
  const lines: string[] = [];
  for (let row = 0; row < rows; row += 1) {
    const level = rows - 1 - row;
    const hasLabel = labelled.has(level);
    const label = hasLabel ? axisLabel(layout, level) : "";
    const axis = dim(label.padStart(gutter - 2) + " " + (hasLabel ? "┤" : "│"));
    lines.push(axis + paintRow(grid[row] ?? [], series, layout.plotWidth));
  }
  lines.push(dim(" ".repeat(gutter - 1) + "└" + tickLine(options.ticks, layout)));
  return lines;
}
