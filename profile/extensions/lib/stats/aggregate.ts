import { codeModeSplit, FEATURE_CODE_MODE, FEATURE_SUBAGENTS } from "./features.ts";
import { type CallRecord, type CallTokens, totalTokens } from "./records.ts";
import {
  isAutoTrigger,
  isBuiltInFallback,
  isNoOpFallback,
  type CompactionEvent,
  type LaneEvent,
} from "./compaction.ts";
import {
  estimateSpeed,
  MIN_CONFIDENT_SAMPLES,
  MIN_ESTIMATE_SAMPLES,
  type SpeedEstimate,
  type SpeedSample,
} from "./estimate.ts";
import {
  baseModelId,
  fastPriceMultiplier,
  fastStateOf,
  isKnownFreeModel,
  tierRates,
  type FastState,
  type ModelPrices,
  type PriceLookup,
} from "./fast.ts";

export type Period = "24h" | "3d" | "7d" | "30d" | "all";
const PERIODS: readonly Period[] = ["24h", "3d", "7d", "30d", "all"];
export const DEFAULT_PERIOD: Period = "30d";

export function isPeriod(value: string): value is Period {
  return PERIODS.some((period) => period === value);
}

export type Scope = "all" | "project";
export const DEFAULT_SCOPE: Scope = "all";

export type StatsSelection = { period: Period; scope: Scope };

export function nextPeriod(period: Period): Period {
  const index = PERIODS.indexOf(period);
  return PERIODS[(index + 1) % PERIODS.length] ?? DEFAULT_PERIOD;
}

export function periodLabel(period: Period): string {
  if (period === "24h") return "Last 24 hours";
  if (period === "3d") return "Last 3 days";
  if (period === "7d") return "Last 7 days";
  if (period === "30d") return "Last 30 days";
  return "All time";
}

function periodDays(period: Period): number | undefined {
  if (period === "3d") return 3;
  if (period === "7d") return 7;
  if (period === "30d") return 30;
  return undefined;
}

export function toggleScope(scope: Scope): Scope {
  return scope === "all" ? "project" : "all";
}

export function scopeLabel(scope: Scope): string {
  return scope === "all" ? "all projects" : "this project";
}

const HOUR_MS = 3_600_000;

export function periodStart(period: Period, now: number): number | undefined {
  if (period === "24h") return now - HOUR_MS * 24;
  const days = periodDays(period);
  if (days === undefined) return undefined;
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - (days - 1));
  return start.getTime();
}

const ALL_TIME_CHART_DAYS = 60;

type BucketUnit = "day" | "hour";

export function bucketUnitOf(period: Period): BucketUnit {
  return period === "24h" ? "hour" : "day";
}

export function hourStart(at: number): number {
  const date = new Date(at);
  return at - (date.getMinutes() * 60_000 + date.getSeconds() * 1000 + date.getMilliseconds());
}

function bucketKey(unit: BucketUnit, at: number): string {
  return unit === "day" ? dayKey(at) : String(hourStart(at));
}

export type Timeline = { unit: BucketUnit; keys: string[] };

export function timelineOf(period: Period, now: number): Timeline {
  const unit = bucketUnitOf(period);
  const keys: string[] = [];
  if (unit === "hour") {
    const first = hourStart(now - HOUR_MS * 24);
    for (let at = hourStart(now); at >= first; at = hourStart(at - 1)) keys.unshift(String(at));
    return { unit, keys };
  }
  const days = periodDays(period) ?? ALL_TIME_CHART_DAYS;
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    const date = new Date(now);
    date.setDate(date.getDate() - offset);
    keys.push(dayKey(date.getTime()));
  }
  return { unit, keys };
}

type DedupedRecords = { records: CallRecord[]; duplicates: number };

export function dedupeRecords(records: readonly CallRecord[]): DedupedRecords {
  const seen = new Set<string>();
  const kept: CallRecord[] = [];
  let duplicates = 0;
  for (const record of records) {
    if (seen.has(record.key)) {
      duplicates += 1;
      continue;
    }
    seen.add(record.key);
    kept.push(record);
  }
  return { records: kept, duplicates };
}

type RecordFilter = {
  period: Period;
  scope: Scope;
  projectDirs: readonly string[];
  now: number;
};

function normalizeDir(dir: string): string {
  const trimmed = dir.replace(/[\\/]+$/, "");
  return trimmed.length > 0 ? trimmed : dir;
}

export function filterRecords(records: readonly CallRecord[], filter: RecordFilter): CallRecord[] {
  const start = periodStart(filter.period, filter.now);
  const dirs = new Set(filter.projectDirs.map(normalizeDir));
  return records.filter((record) => {
    if (start !== undefined && record.at < start) return false;
    if (filter.scope === "project" && !dirs.has(normalizeDir(record.cwd))) return false;
    return true;
  });
}

export type { ModelPrices, PriceLookup } from "./fast.ts";

export type Breakdown = {
  key: string;
  calls: number;
  tokens: CallTokens;
  cost: number;
  share: number;
};

export type SpeedRow = {
  key: string;
  model: string;
  fast: FastState | undefined;
  calls: number;
  outputTokens: number;
  timedCalls: number;
  burstCalls: number;
  generationTokPerSec: number | undefined;
  ttftMedianMs: number | undefined;
  ttftP90Ms: number | undefined;
  estimate: SpeedEstimate | undefined;
};

export type DayBucket = { day: string; tokens: number; cost: number; calls: number };

type TimelineData = {
  unit: BucketUnit;
  totals: Map<string, DayBucket>;
  byModel: Map<string, Map<string, number>>;
  speed: Map<string, Map<string, SpeedAccumulator>>;
};

export type StatsReport = {
  calls: number;
  failedCalls: number;
  sessions: number;
  tokens: CallTokens;
  recordedCost: number;
  estimatedCost: number;
  estimatedCalls: number;
  unpricedCalls: number;
  unpricedTokens: number;
  byModel: Breakdown[];
  byFeature: Breakdown[];
  byCodeMode: Breakdown[];
  byDay: DayBucket[];
  timeline: TimelineData;
  speed: { byProvider: SpeedRow[]; byModel: SpeedRow[] };
  context: ContextStats;
  compaction: CompactionSummary;
  firstAt: number | undefined;
  lastAt: number | undefined;
};

function emptyTokens(): CallTokens {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

function addTokens(into: CallTokens, tokens: CallTokens): void {
  into.input += tokens.input;
  into.output += tokens.output;
  into.cacheRead += tokens.cacheRead;
  into.cacheWrite += tokens.cacheWrite;
}

export function dayKey(at: number): string {
  const date = new Date(at);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

function featureOf(record: CallRecord): string {
  return record.isSubagent ? FEATURE_SUBAGENTS : record.feature;
}

function estimateCost(
  record: CallRecord,
  prices: ModelPrices,
  fast: FastState | undefined,
): number {
  const rates = tierRates(prices, record);
  const tokens = record.tokens;
  const list =
    (tokens.input * rates.input +
      tokens.output * rates.output +
      tokens.cacheRead * rates.cacheRead +
      tokens.cacheWrite * rates.cacheWrite) /
    1_000_000;
  return fast === "on"
    ? list * fastPriceMultiplier(record.provider, baseModelId(record.model))
    : list;
}

function percentile(sorted: readonly number[], fraction: number): number | undefined {
  if (sorted.length === 0) return undefined;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1));
  return sorted[index];
}

type SpeedAccumulator = {
  model: string;
  fast: FastState | undefined;
  samples: SpeedSample[];
  calls: number;
  outputTokens: number;
  timedCalls: number;
  burstCalls: number;
  timedOutputTokens: number;
  generationMs: number;
  ttfts: number[];
};

function fastOrder(fast: FastState | undefined): number {
  if (fast === "on") return 0;
  return fast === "off" ? 1 : 2;
}

function newSpeed(model: string, fast: FastState | undefined): SpeedAccumulator {
  return {
    model,
    fast,
    samples: [],
    calls: 0,
    outputTokens: 0,
    timedCalls: 0,
    burstCalls: 0,
    timedOutputTokens: 0,
    generationMs: 0,
    ttfts: [],
  };
}

const BURST_SHARE = 0.05;
const BURST_TOKENS_PER_MS = 0.5;

function arrivedAtOnce(outputTokens: number, generationMs: number, durationMs: number): boolean {
  return (
    generationMs < BURST_SHARE * durationMs && outputTokens > BURST_TOKENS_PER_MS * generationMs
  );
}

function measuredTokPerSec(speed: SpeedAccumulator): number | undefined {
  const measured = speed.timedCalls - speed.burstCalls;
  const isRepresentative = measured >= speed.burstCalls || measured >= MIN_CONFIDENT_SAMPLES;
  if (!isRepresentative || speed.generationMs <= 0) return undefined;
  return speed.timedOutputTokens / (speed.generationMs / 1000);
}

function addSpeed(into: SpeedAccumulator, record: CallRecord): void {
  const duration = record.durationMs;
  if (duration === undefined || duration <= 0 || record.tokens.output <= 0) return;
  if (record.stopReason === "error" || record.stopReason === "aborted") return;
  into.calls += 1;
  into.outputTokens += record.tokens.output;
  into.samples.push({ output: record.tokens.output, durationMs: duration });
  const ttft = record.ttftMs;
  if (ttft === undefined || ttft < 0 || ttft >= duration) return;
  into.timedCalls += 1;
  into.ttfts.push(ttft);
  const generationMs = duration - ttft;
  if (arrivedAtOnce(record.tokens.output, generationMs, duration)) {
    into.burstCalls += 1;
    return;
  }
  into.timedOutputTokens += record.tokens.output;
  into.generationMs += generationMs;
}

function finishSpeed(key: string, speed: SpeedAccumulator): SpeedRow {
  const sorted = [...speed.ttfts].sort((a, b) => a - b);
  return {
    key,
    model: speed.model,
    fast: speed.fast,
    calls: speed.calls,
    outputTokens: speed.outputTokens,
    timedCalls: speed.timedCalls,
    burstCalls: speed.burstCalls,
    generationTokPerSec: measuredTokPerSec(speed),
    ttftMedianMs: percentile(sorted, 0.5),
    ttftP90Ms: percentile(sorted, 0.9),
    estimate: estimateSpeed(speed.samples),
  };
}

const TREND_FIT_POINTS = 150;

export function bucketTokPerSec(speed: SpeedAccumulator | undefined): number | undefined {
  if (speed === undefined) return undefined;
  const measured = measuredTokPerSec(speed);
  if (measured !== undefined) return measured;
  if (speed.samples.length < MIN_ESTIMATE_SAMPLES) return undefined;
  return estimateSpeed(speed.samples, TREND_FIT_POINTS)?.tokPerSec;
}

type Charge = { calls: number; tokens: CallTokens; cost: number };

function accumulate(
  map: Map<string, Charge>,
  key: string,
  { calls, tokens, cost }: Charge,
  weight = 1,
): void {
  const entry = map.get(key) ?? { calls: 0, tokens: emptyTokens(), cost: 0 };
  entry.calls += calls * weight;
  addTokens(entry.tokens, scaleTokens(tokens, weight));
  entry.cost += cost * weight;
  map.set(key, entry);
}

function scaleTokens(tokens: CallTokens, weight: number): CallTokens {
  if (weight === 1) return tokens;
  return {
    input: Math.round(tokens.input * weight),
    output: Math.round(tokens.output * weight),
    cacheRead: Math.round(tokens.cacheRead * weight),
    cacheWrite: Math.round(tokens.cacheWrite * weight),
  };
}

function toBreakdown(map: Map<string, Charge>, allTokens: number): Breakdown[] {
  return [...map]
    .map(([key, entry]) => ({
      key,
      calls: entry.calls,
      tokens: entry.tokens,
      cost: entry.cost,
      share: allTokens > 0 ? totalTokens(entry.tokens) / allTokens : 0,
    }))
    .sort((a, b) => b.share - a.share || b.cost - a.cost || a.key.localeCompare(b.key));
}

type ContextStats = {
  calls: number;
  over100k: number;
  over200k: number;
  over400k: number;
  medianContext: number | undefined;
  p90Context: number | undefined;
};

type CompactionProviderRow = {
  provider: string;
  builtIn: number;
  serverSide: number;
  host: number;
  unknown: number;
  fallbacks: number;
  noOps: number;
};

type CompactionSummary = {
  total: number;
  manual: number;
  auto: number;
  autoBy: { threshold: number; overflow: number; idle: number; contextCap: number };
  unknownTrigger: number;
  byProvider: CompactionProviderRow[];
  fallbacks: number;
  noOps: number;
};

export function contextStats(records: readonly CallRecord[]): ContextStats {
  const sizes = records
    .filter(
      (record) => record.kind === "assistant" && !record.failed && record.countsOnly !== "call",
    )
    .map((record) => record.tokens.input + record.tokens.cacheRead + record.tokens.cacheWrite)
    .sort((a, b) => a - b);
  return {
    calls: sizes.length,
    over100k: sizes.filter((size) => size >= 100_000).length,
    over200k: sizes.filter((size) => size >= 200_000).length,
    over400k: sizes.filter((size) => size >= 400_000).length,
    medianContext: percentile(sizes, 0.5),
    p90Context: percentile(sizes, 0.9),
  };
}

export function compactionSummary(
  compactions: readonly CompactionEvent[],
  lanes: readonly LaneEvent[],
): CompactionSummary {
  const rows = new Map<string, CompactionProviderRow>();
  const row = (provider: string): CompactionProviderRow => {
    const existing = rows.get(provider);
    if (existing !== undefined) return existing;
    const created = {
      provider,
      builtIn: 0,
      serverSide: 0,
      host: 0,
      unknown: 0,
      fallbacks: 0,
      noOps: 0,
    };
    rows.set(provider, created);
    return created;
  };
  let manual = 0;
  let auto = 0;
  const autoBy = { threshold: 0, overflow: 0, idle: 0, contextCap: 0 };
  for (const event of compactions) {
    const target = row(event.provider);
    if (event.method === "built-in") target.builtIn += 1;
    else if (event.method === "server-side") target.serverSide += 1;
    else if (event.method === "host") target.host += 1;
    else target.unknown += 1;
    if (event.trigger === "manual") manual += 1;
    else if (isAutoTrigger(event.trigger)) {
      auto += 1;
      if (event.trigger === "threshold") autoBy.threshold += 1;
      else if (event.trigger === "overflow") autoBy.overflow += 1;
      else if (event.trigger === "idle") autoBy.idle += 1;
      else autoBy.contextCap += 1;
    }
  }
  let fallbacks = 0;
  let noOps = 0;
  for (const lane of lanes) {
    if (isNoOpFallback(lane)) {
      row(lane.provider).noOps += 1;
      noOps += 1;
    } else if (isBuiltInFallback(lane)) {
      row(lane.provider).fallbacks += 1;
      fallbacks += 1;
    }
  }
  const byProvider = [...rows.values()].sort(
    (a, b) =>
      b.builtIn +
        b.serverSide +
        b.host +
        b.unknown -
        (a.builtIn + a.serverSide + a.host + a.unknown) || a.provider.localeCompare(b.provider),
  );
  return {
    total: compactions.length,
    manual,
    auto,
    autoBy,
    unknownTrigger: compactions.length - manual - auto,
    byProvider,
    fallbacks,
    noOps,
  };
}

export function filterEvents<Event extends { key: string; at: number; cwd: string }>(
  events: readonly Event[],
  filter: RecordFilter,
): Event[] {
  const start = periodStart(filter.period, filter.now);
  const dirs = new Set(filter.projectDirs.map(normalizeDir));
  const seen = new Set<string>();
  return events.filter((event) => {
    if (seen.has(event.key)) return false;
    seen.add(event.key);
    if (start !== undefined && event.at < start) return false;
    if (filter.scope === "project" && !dirs.has(normalizeDir(event.cwd))) return false;
    return true;
  });
}

function modelKey(record: CallRecord): string {
  return `${record.provider}/${record.model}`;
}

type AggregateOptions = {
  priceLookup?: PriceLookup;
  compactions?: readonly CompactionEvent[];
  laneEvents?: readonly LaneEvent[];
  unit?: BucketUnit;
};

type StatsAccumulator = {
  unit: BucketUnit;
  tokens: CallTokens;
  sessions: Set<string>;
  byModel: Map<string, Charge>;
  byFeature: Map<string, Charge>;
  byCodeMode: Map<string, Charge>;
  byDay: Map<string, DayBucket>;
  timelineTotals: Map<string, DayBucket>;
  timelineByModel: Map<string, Map<string, number>>;
  timelineSpeed: Map<string, Map<string, SpeedAccumulator>>;
  speedByProvider: Map<string, SpeedAccumulator>;
  speedByModel: Map<string, SpeedAccumulator>;
  calls: number;
  failedCalls: number;
  recordedCost: number;
  estimatedCost: number;
  estimatedCalls: number;
  unpricedCalls: number;
  unpricedTokens: number;
  firstAt: number | undefined;
  lastAt: number | undefined;
};

function newStatsAccumulator(unit: BucketUnit): StatsAccumulator {
  return {
    unit,
    tokens: emptyTokens(),
    sessions: new Set(),
    byModel: new Map(),
    byFeature: new Map(),
    byCodeMode: new Map(),
    byDay: new Map(),
    timelineTotals: new Map(),
    timelineByModel: new Map(),
    timelineSpeed: new Map(),
    speedByProvider: new Map(),
    speedByModel: new Map(),
    calls: 0,
    failedCalls: 0,
    recordedCost: 0,
    estimatedCost: 0,
    estimatedCalls: 0,
    unpricedCalls: 0,
    unpricedTokens: 0,
    firstAt: undefined,
    lastAt: undefined,
  };
}

function resolveCallCost(
  acc: StatsAccumulator,
  record: CallRecord,
  fast: FastState | undefined,
  priceLookup: PriceLookup | undefined,
): number {
  const cost = record.cost.total;
  const total = totalTokens(record.tokens);
  if (cost !== 0 || total <= 0) {
    acc.recordedCost += cost;
    return cost;
  }
  const base = baseModelId(record.model);
  const prices = priceLookup?.(record.provider, base);
  const estimate = prices === undefined ? 0 : estimateCost(record, prices, fast);
  if (estimate > 0) {
    acc.estimatedCost += estimate;
    acc.estimatedCalls += 1;
    return estimate;
  }
  if (!isKnownFreeModel(record.provider, base)) {
    acc.unpricedCalls += 1;
    acc.unpricedTokens += total;
  }
  return cost;
}

function addToBucket(
  buckets: Map<string, DayBucket>,
  key: string,
  { calls, tokens, cost }: Charge,
): void {
  const bucket = buckets.get(key) ?? { day: key, tokens: 0, cost: 0, calls: 0 };
  bucket.tokens += totalTokens(tokens);
  bucket.cost += cost;
  bucket.calls += calls;
  buckets.set(key, bucket);
}

function addBreakdowns(acc: StatsAccumulator, record: CallRecord, charge: Charge): void {
  accumulate(acc.byModel, modelKey(record), charge);
  const feature = featureOf(record);
  accumulate(acc.byFeature, feature, charge);
  if (feature !== FEATURE_CODE_MODE) return;
  for (const [bucket, weight] of codeModeSplit(record.nestedCalls))
    accumulate(acc.byCodeMode, bucket, charge, weight);
}

function addTimeline(acc: StatsAccumulator, record: CallRecord, charge: Charge): string {
  const day = dayKey(record.at);
  addToBucket(acc.byDay, day, charge);
  const slot = acc.unit === "day" ? day : bucketKey(acc.unit, record.at);
  addToBucket(acc.timelineTotals, slot, charge);
  const series = acc.timelineByModel.get(modelKey(record)) ?? new Map<string, number>();
  series.set(slot, (series.get(slot) ?? 0) + totalTokens(charge.tokens));
  acc.timelineByModel.set(modelKey(record), series);
  return slot;
}

function addAssistantSpeed(
  acc: StatsAccumulator,
  record: CallRecord,
  slot: string,
  fast: FastState | undefined,
): void {
  const provider = acc.speedByProvider.get(record.provider) ?? newSpeed(record.provider, undefined);
  addSpeed(provider, record);
  acc.speedByProvider.set(record.provider, provider);
  const base = `${record.provider}/${baseModelId(record.model)}`;
  const key = fast === undefined ? base : `${base}|${fast}`;
  const model = acc.speedByModel.get(key) ?? newSpeed(base, fast);
  addSpeed(model, record);
  acc.speedByModel.set(key, model);
  const trend = acc.timelineSpeed.get(base) ?? new Map<string, SpeedAccumulator>();
  const point = trend.get(slot) ?? newSpeed(base, undefined);
  addSpeed(point, record);
  trend.set(slot, point);
  acc.timelineSpeed.set(base, trend);
}

function addRecord(
  acc: StatsAccumulator,
  record: CallRecord,
  priceLookup: PriceLookup | undefined,
): void {
  const isBilled = record.countsOnly !== "call";
  if (isBilled) acc.sessions.add(record.sessionId);
  if (record.failed) {
    acc.failedCalls += 1;
    return;
  }
  const calls = record.countsOnly === "usage" ? 0 : 1;
  acc.calls += calls;
  const fast = fastStateOf(record, priceLookup);
  const charge = isBilled
    ? { calls, tokens: record.tokens, cost: resolveCallCost(acc, record, fast, priceLookup) }
    : { calls, tokens: emptyTokens(), cost: 0 };
  addTokens(acc.tokens, charge.tokens);
  addBreakdowns(acc, record, charge);
  const slot = addTimeline(acc, record, charge);
  if (record.kind === "assistant") addAssistantSpeed(acc, record, slot, fast);
  if (acc.firstAt === undefined || record.at < acc.firstAt) acc.firstAt = record.at;
  if (acc.lastAt === undefined || record.at > acc.lastAt) acc.lastAt = record.at;
}

function speedRows(map: Map<string, SpeedAccumulator>): SpeedRow[] {
  const rows = [...map]
    .map(([key, speed]) => finishSpeed(key, speed))
    .filter((row) => row.calls > 0);
  const perModel = new Map<string, number>();
  for (const row of rows)
    perModel.set(row.model, (perModel.get(row.model) ?? 0) + row.outputTokens);
  return rows.sort(
    (a, b) =>
      (perModel.get(b.model) ?? 0) - (perModel.get(a.model) ?? 0) ||
      a.model.localeCompare(b.model) ||
      fastOrder(a.fast) - fastOrder(b.fast),
  );
}

export function aggregateStats(
  records: readonly CallRecord[],
  options: AggregateOptions = {},
): StatsReport {
  const acc = newStatsAccumulator(options.unit ?? "day");
  for (const record of records) addRecord(acc, record, options.priceLookup);
  const allTokens = totalTokens(acc.tokens);
  return {
    calls: acc.calls,
    failedCalls: acc.failedCalls,
    sessions: acc.sessions.size,
    tokens: acc.tokens,
    recordedCost: acc.recordedCost,
    estimatedCost: acc.estimatedCost,
    estimatedCalls: acc.estimatedCalls,
    unpricedCalls: acc.unpricedCalls,
    unpricedTokens: acc.unpricedTokens,
    byModel: toBreakdown(acc.byModel, allTokens),
    byFeature: toBreakdown(acc.byFeature, allTokens),
    byCodeMode: toBreakdown(acc.byCodeMode, allTokens),
    context: contextStats(records),
    compaction: compactionSummary(options.compactions ?? [], options.laneEvents ?? []),
    byDay: [...acc.byDay.values()].sort((a, b) => a.day.localeCompare(b.day)),
    timeline: {
      unit: acc.unit,
      totals: acc.timelineTotals,
      byModel: acc.timelineByModel,
      speed: acc.timelineSpeed,
    },
    speed: { byProvider: speedRows(acc.speedByProvider), byModel: speedRows(acc.speedByModel) },
    firstAt: acc.firstAt,
    lastAt: acc.lastAt,
  };
}
