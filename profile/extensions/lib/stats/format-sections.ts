import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { formatCost, formatTokens } from "../session-usage.ts";
import type { DayBucket, SpeedRow } from "./aggregate.ts";
import { FEATURE_CODE_MODE } from "./features.ts";
import {
  levelRows,
  sparklineAxis,
  sparklineRows,
  throughputTrendLines,
  timelineAxis,
  tokensPerDayChart,
} from "./format-charts.ts";
import {
  bar,
  CHART_GUTTER,
  clockHour,
  COLLAPSED_ROWS,
  count,
  fit,
  MIN_FITTED_CHART_ROWS,
  packedDim,
  percent,
  right,
  rowLabel,
  shortDay,
  STATS_SECTION_ROWS,
  type SectionContext,
  type StatsSection,
  withoutSuffix,
} from "./format-layout.ts";
import { breakdownRows, LOW_SAMPLE_LONG, LOW_SAMPLE_SHORT, speedTable } from "./format-tables.ts";
import { providerDisplayName } from "./names.ts";
import { totalTokens } from "./records.ts";

function factsLine(ctx: SectionContext, items: readonly string[]): string[] {
  const { layout, p } = ctx;
  if (layout.compact) return items.map((item) => p.text(`  ${item}`));
  return [p.text(`  ${items.join(p.dim(" · "))}`)];
}

function totalsLines(ctx: SectionContext): string[] {
  const { report, p } = ctx;
  const { dim } = p;
  const lines: string[] = [p.heading("Summary")];
  const cost = report.recordedCost + report.estimatedCost;
  lines.push(
    p.text(
      `  Total tokens ${p.key(formatTokens(totalTokens(report.tokens)))}${dim(" · ")}Cost ${p.key(formatCost(cost))}`,
    ),
  );
  if (report.estimatedCalls > 0)
    lines.push(
      dim(
        `  ${formatCost(report.estimatedCost)} of it estimated at current list prices (${count(report.estimatedCalls)} calls)`,
      ),
    );
  if (report.unpricedCalls > 0)
    lines.push(
      dim(
        `  ${count(report.unpricedCalls)} calls have no known price (${formatTokens(report.unpricedTokens)} tokens)`,
      ),
    );
  lines.push(
    ...factsLine(ctx, [
      `Input ${formatTokens(report.tokens.input)}`,
      `Output ${formatTokens(report.tokens.output)}`,
      `Cache read ${formatTokens(report.tokens.cacheRead)}`,
      `Cache write ${formatTokens(report.tokens.cacheWrite)}`,
    ]),
    ...factsLine(ctx, [
      `Calls ${count(report.calls)}`,
      `Failed ${count(report.failedCalls)}`,
      `Sessions ${count(report.sessions)}`,
      `Active days ${count(report.byDay.length)}`,
    ]),
  );
  return lines;
}

function activityHeading(ctx: SectionContext): string {
  const { timeline, layout, p } = ctx;
  const hourly = timeline.unit === "hour";
  const span = hourly ? "last 24 hours" : `last ${timeline.keys.length} days`;
  const detail = layout.chartRows > 0 ? ", total and per model" : "";
  return p.heading(hourly ? "Tokens per hour" : "Tokens per day") + p.dim(` (${span}${detail})`);
}

function activityPlot(ctx: SectionContext): string[] {
  const { report, options, layout, p, timeline } = ctx;
  const window = timeline.keys.length;
  if (layout.chartRows > 0 && window <= layout.tableWidth - CHART_GUTTER) {
    return tokensPerDayChart(report, timeline, layout, p, ctx.names, ctx.modelColours);
  }
  if (timeline.unit === "hour") {
    const values = timeline.keys.map((key) => report.timeline.totals.get(key)?.tokens ?? 0);
    const rows = levelRows(values, Math.max(0, ...values), 3, p);
    return [
      ...Array.from(rows, (row) => `  ${row}`),
      p.dim(`  ${timelineAxis(timeline, window, options.now)}`),
    ];
  }
  const sparkWindow = Math.min(window, layout.width - 2);
  const rows = sparklineRows(report.byDay, sparkWindow, options.now, 3, p);
  return [
    ...Array.from(rows, (row) => `  ${row}`),
    p.dim(`  ${sparklineAxis(sparkWindow, options.now)}`),
  ];
}

function busiestBucket(ctx: SectionContext): DayBucket | undefined {
  const { report, timeline } = ctx;
  const buckets = timeline.unit === "hour" ? [...report.timeline.totals.values()] : report.byDay;
  return buckets.reduce<DayBucket | undefined>(
    (best, bucket) => (best === undefined || bucket.tokens > best.tokens ? bucket : best),
    undefined,
  );
}

function busiestLine(ctx: SectionContext, peak: DayBucket | undefined): string {
  const { layout, p, timeline } = ctx;
  if (peak === undefined) return p.dim("  no activity");
  const when =
    timeline.unit === "hour"
      ? `  busiest hour ${clockHour(Number(peak.day))}`
      : `  busiest day ${shortDay(peak.day)}`;
  const calls = layout.compact ? "" : ` · ${count(peak.calls)} calls`;
  return p.dim(`${when} · ${formatTokens(peak.tokens)} tokens${calls}`);
}

function summaryLines(ctx: SectionContext): string[] {
  const totals = totalsLines(ctx);
  const heading = activityHeading(ctx);
  const peak = busiestBucket(ctx);
  return [...totals, "", heading, ...activityPlot(ctx), busiestLine(ctx, peak)];
}

function modelLines(ctx: SectionContext, collapsedRows = COLLAPSED_ROWS): string[] {
  const { report, options, layout, p } = ctx;
  return [
    p.heading("By Model") + p.dim(" (share of tokens)"),
    ...breakdownRows(
      report.byModel,
      options.expanded,
      p,
      layout,
      ctx.names,
      true,
      ctx.modelColours,
      new Map(),
      ctx.providerSuffix,
      collapsedRows,
    ),
  ];
}

function featureLines(ctx: SectionContext, collapsedRows = COLLAPSED_ROWS): string[] {
  const { report, options, layout, p } = ctx;
  return [
    p.heading("By Feature") + p.dim(" (what triggered the call)"),
    ...breakdownRows(
      report.byFeature,
      options.expanded,
      p,
      layout,
      ctx.names,
      false,
      undefined,
      new Map([[FEATURE_CODE_MODE, report.byCodeMode]]),
      undefined,
      collapsedRows,
    ),
  ];
}

type Compaction = SectionContext["report"]["compaction"];

type FactFormat = { label: number; column: number; width: number; p: SectionContext["p"] };

const COMPACTION_PROVIDER_COLUMNS: ReadonlyArray<[string, number]> = [
  ["built-in", 9],
  ["server", 7],
  ["host", 5],
  ["unknown", 8],
  ["fallbk", 7],
  ["no-op", 6],
];

const COMPACTION_PROVIDER_NOTE =
  "method from each checkpoint's strategy; trigger from the checkpoint's recorded trigger, else a lane record naming its candidate; unknown = written before triggers were recorded";

function packFacts(facts: readonly string[], column: number, width: number): string[] {
  const packed: string[] = [];
  let current = "";
  for (const fact of facts) {
    const next = current === "" ? fact : `${current} · ${fact}`;
    if (current !== "" && column + visibleWidth(next) > width) {
      packed.push(current);
      current = fact;
    } else current = next;
  }
  if (current !== "") packed.push(current);
  return packed;
}

function factRows(
  format: FactFormat,
  label: string,
  facts: readonly string[],
  tone: (text: string) => string,
): string[] {
  const room = Math.max(8, format.width - format.column);
  return packFacts(facts, format.column, format.width).map((packed, index) => {
    const body = fit(packed, room).trimEnd();
    if (index === 0) return format.p.text(`  ${fit(label, format.label)} `) + tone(body);
    return tone(`${" ".repeat(format.column)}${body}`);
  });
}

function contextShareLines(ctx: SectionContext): string[] {
  const { report, layout, p } = ctx;
  const context = report.context;
  const contextRows: Array<[string, number]> = [
    ["≥100K", context.over100k],
    ["≥200K", context.over200k],
    ["≥400K", context.over400k],
  ];
  const contextLabel = layout.label - 2;
  return contextRows.map(([name, calls], rank) => {
    const share = context.calls > 0 ? calls / context.calls : 0;
    const tint = (text: string): string => p.series(rank, text);
    const cells = [tint("  ●") + p.text(` ${fit(name, contextLabel)}`)];
    if (layout.bar > 0) cells.push(bar(share, layout.bar, tint, p));
    cells.push(
      p.text(right(percent(share), 6)),
      p.dim(
        right(layout.bar > 0 ? `${count(calls)} calls` : count(calls), layout.bar > 0 ? 11 : 6),
      ),
    );
    return cells.join(" ");
  });
}

function compactionMethodFacts(compaction: Compaction): string[] {
  const methods = compaction.byProvider.reduce(
    (sum, row) => ({
      builtIn: sum.builtIn + row.builtIn,
      serverSide: sum.serverSide + row.serverSide,
      host: sum.host + row.host,
      unknown: sum.unknown + row.unknown,
    }),
    { builtIn: 0, serverSide: 0, host: 0, unknown: 0 },
  );
  return [
    `built-in ${count(methods.builtIn)}`,
    `server-side ${count(methods.serverSide)}`,
    ...(methods.host > 0 ? [`pi host ${count(methods.host)}`] : []),
    ...(methods.unknown > 0 ? [`unknown ${count(methods.unknown)}`] : []),
  ];
}

function autoTriggerFact(compaction: Compaction, expanded: boolean): string {
  const by = compaction.autoBy;
  const autoAll: Array<[string, number]> = [
    ["threshold", by.threshold],
    ["overflow", by.overflow],
    ["idle", by.idle],
    ["context cap", by.contextCap],
  ];
  const autoParts = autoAll.filter(([, n]) => n > 0);
  if (!expanded || autoParts.length === 0) return `auto ${count(compaction.auto)}`;
  const parts = autoParts.map(([name, n]) => `${name} ${count(n)}`).join(", ");
  return `auto ${count(compaction.auto)} (${parts})`;
}

function compactionTriggerFacts(compaction: Compaction, expanded: boolean): string[] {
  return [
    `manual ${count(compaction.manual)}`,
    autoTriggerFact(compaction, expanded),
    ...(compaction.unknownTrigger > 0 ? [`unknown ${count(compaction.unknownTrigger)}`] : []),
  ];
}

function compactionFactLines(ctx: SectionContext, format: FactFormat): string[] {
  const { report, options, p } = ctx;
  const compaction = report.compaction;
  const methodFacts = compactionMethodFacts(compaction);
  const triggerFacts = compactionTriggerFacts(compaction, options.expanded);
  const lines = factRows(
    format,
    "Compactions",
    [p.key(count(compaction.total)), ...methodFacts.map(p.dim)],
    p.text,
  );
  if (compaction.total > 0) lines.push(...factRows(format, "Trigger", triggerFacts, p.text));
  if (compaction.fallbacks + compaction.noOps > 0)
    lines.push(
      ...factRows(
        format,
        "",
        [
          `${count(compaction.fallbacks)} native→built-in fallbacks`,
          `${count(compaction.noOps)} no-ops (nothing to summarize)`,
        ],
        p.dim,
      ),
    );
  return lines;
}

function compactionProviderLines(ctx: SectionContext): string[] {
  const { report, options, layout, p } = ctx;
  const { byProvider } = report.compaction;
  if (byProvider.length === 0) return [];
  const providerLabel = Math.max(10, Math.min(20, layout.label - 2));
  const shownCols =
    layout.width >= 64 ? COMPACTION_PROVIDER_COLUMNS : COMPACTION_PROVIDER_COLUMNS.slice(0, 2);
  const lines = [
    p.text("  By provider"),
    p.dim(
      [`  ${fit("", providerLabel)}`, ...shownCols.map(([name, width]) => right(name, width))].join(
        " ",
      ),
    ),
  ];
  byProvider.forEach((row, rank) => {
    const values = [row.builtIn, row.serverSide, row.host, row.unknown, row.fallbacks, row.noOps];
    const cells = [
      p.series(rank, "  ●") +
        p.text(` ${fit(providerDisplayName(row.provider), providerLabel - 2)}`),
      ...shownCols.map(([, width], index) =>
        (values[index] ?? 0) > 0
          ? p.text(right(count(values[index] ?? 0), width))
          : p.dim(right("0", width)),
      ),
    ];
    lines.push(cells.join(" "));
  });
  if (options.expanded)
    lines.push(
      ...wrapTextWithAnsi(COMPACTION_PROVIDER_NOTE, layout.width - 2).map((line) =>
        p.dim(`  ${line}`),
      ),
    );
  return lines;
}

function contextLines(ctx: SectionContext): string[] {
  const { report, layout, p } = ctx;
  const context = report.context;
  const factLabel = Math.min(layout.label, 14);
  const format: FactFormat = {
    label: factLabel,
    column: 2 + factLabel + 1,
    width: layout.width,
    p,
  };
  const heading =
    p.heading("Context & Compaction") + p.dim(layout.compact ? "" : " (input + cache per call)");
  return [
    heading,
    ...contextShareLines(ctx),
    ...factRows(
      format,
      "Median context",
      [
        p.key(formatTokens(context.medianContext ?? 0)),
        `p90 ${p.key(formatTokens(context.p90Context ?? 0))}`,
      ],
      p.text,
    ),
    ...compactionFactLines(ctx, format),
    ...compactionProviderLines(ctx),
  ];
}

function throughputHeadingNote(layout: SectionContext["layout"]): string {
  if (layout.compact) return " (per model; generation tok/s)";
  if (layout.width >= 80) {
    return " (per model and Fast mode; tok/s after the first token, TTFT median)";
  }
  return " (per model and Fast; generation tok/s, TTFT median)";
}

function speedLegend(
  table: ReturnType<typeof speedTable>,
  layout: SectionContext["layout"],
): string[] {
  const legend: string[] = [];
  if (table.anyFitted) {
    legend.push(
      layout.compact ? "est. fitted from timing" : "est. = fitted from request timing (Theil-Sen)",
    );
  }
  if (table.anyLow) {
    legend.push(
      table.low === LOW_SAMPLE_LONG
        ? `${LOW_SAMPLE_LONG} = fewer than 25 calls`
        : `${LOW_SAMPLE_SHORT} under 25 calls`,
    );
  }
  return legend;
}

function burstLines(rows: readonly SpeedRow[], ctx: SectionContext): string[] {
  const { layout, p, names, providerSuffix } = ctx;
  const skipped = new Map<string, number>();
  for (const { model, burstCalls } of rows)
    if (burstCalls > 0) skipped.set(model, (skipped.get(model) ?? 0) + burstCalls);
  if (skipped.size === 0) return [];
  const items = [...skipped].map(([model, calls]) => {
    const shown = count(calls);
    const named = rowLabel(model, names, true);
    const label = providerSuffix ? named : withoutSuffix(named);
    return `${fit(label, Math.min(visibleWidth(label), layout.width - shown.length - 3))} ${shown}`;
  });
  const lead = layout.compact
    ? "sent at once, not in tok/s"
    : "calls left out of tok/s, reply arrived all at once";
  return packedDim([lead, ...items], layout, p);
}

function throughputLines(ctx: SectionContext): string[] {
  const { report, options, layout, p, names, providerSuffix, modelColours } = ctx;
  const { heading, dim } = p;
  const lines: string[] = [];
  const allSpeedRows = report.speed.byModel;
  const speedRows = options.expanded ? allSpeedRows : allSpeedRows.slice(0, COLLAPSED_ROWS);
  lines.push(heading("Throughput") + dim(throughputHeadingNote(layout)));
  const anyTiming = allSpeedRows.some((row) => row.timedCalls > 0 || row.estimate !== undefined);
  if (!anyTiming && allSpeedRows.length > 0)
    lines.push(dim("  no timed calls yet and too few to estimate · TTFT is recorded from now on"));
  const table = speedTable(
    speedRows,
    p,
    layout,
    (row) => rowLabel(row.model, names, true),
    providerSuffix ? "keep" : "drop",
    modelColours,
  );
  lines.push(...table.lines);
  const hiddenSpeed = allSpeedRows.length - speedRows.length;
  if (hiddenSpeed > 0) lines.push(dim(`  ${count(hiddenSpeed)} more · Ctrl+O shows all`));
  const legend = speedLegend(table, layout);
  if (legend.length > 0) lines.push(...packedDim(legend, layout, p));
  lines.push(...burstLines(speedRows, ctx));
  if (options.expanded) {
    lines.push("");
    lines.push(p.text("  By provider"));
    lines.push(
      ...speedTable(
        report.speed.byProvider,
        p,
        layout,
        (row) => providerDisplayName(row.model),
        "none",
        undefined,
      ).lines,
    );
  }
  lines.push("", ...throughputTrendLines(ctx));
  return lines;
}

export function footerLines(ctx: SectionContext): string[] {
  const dim = ctx.p.dim;
  if (ctx.options.expanded) return [dim("Metered list price per call")];
  const adds = ctx.options.section === "context" ? "details" : "rows and details";
  return [dim(`Metered list price per call · Ctrl+O expands ${adds}`)];
}

export const SECTION_LINES = {
  summary: summaryLines,
  models: modelLines,
  features: featureLines,
  context: contextLines,
  throughput: throughputLines,
} satisfies Record<StatsSection, (ctx: SectionContext) => string[]>;

export function sectionBody(
  section: StatsSection,
  ctx: SectionContext,
  above: readonly string[],
): string[] {
  const collapsed: SectionContext = { ...ctx, options: { ...ctx.options, expanded: false } };
  const width = ctx.layout.width;
  const rowsOf = (lines: readonly string[]): number =>
    lines.reduce((sum, line) => sum + wrapTextWithAnsi(line, width).length, 0);
  const fixed = rowsOf(above) + 1 + rowsOf(footerLines(collapsed));
  const grow = (
    least: number,
    most: number,
    render: (target: SectionContext, size: number) => string[],
  ): number => {
    let size = least;
    while (size < most && fixed + rowsOf(render(collapsed, size + 1)) <= STATS_SECTION_ROWS)
      size += 1;
    return size;
  };
  if (section === "models" || section === "features") {
    const render = section === "models" ? modelLines : featureLines;
    const total = (section === "models" ? ctx.report.byModel : ctx.report.byFeature).length;
    return render(ctx, grow(COLLAPSED_ROWS, total, render));
  }
  if ((section === "summary" || section === "throughput") && ctx.layout.chartRows > 0) {
    const render = section === "summary" ? summaryLines : throughputLines;
    const tall = (target: SectionContext, chartRows: number): string[] =>
      render({ ...target, layout: { ...target.layout, chartRows } });
    return tall(ctx, grow(MIN_FITTED_CHART_ROWS, STATS_SECTION_ROWS, tall));
  }
  return SECTION_LINES[section](ctx);
}
