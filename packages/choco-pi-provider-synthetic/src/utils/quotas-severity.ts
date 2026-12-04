import type { ProjectionHint, QuotasResponse } from "../types/quotas";

export type RiskSeverity = "none" | "warning" | "high" | "critical";

export interface QuotaWindow {
  id: string;
  label: string;
  usedPercent: number;
  resetsAt: Date;
  windowSeconds: number;
  usedValue: number;
  limitValue: number;
  isCurrency?: boolean;
  showPace?: boolean;
  paceScale?: number;
  limited?: boolean;
  nextAmount?: string;
  nextLabel?: string;
}

export interface WindowProjection {
  pacePercent: number | null;
  progress: number | null;
  projectedPercent: number;
  projectionHorizonMs: number | null;
  timeToEmptyMs: number | null;
  usedPercent: number;
}

export interface RiskAssessment extends WindowProjection {
  usedFloorPercent: number | null;
  warnProjectedPercent: number | null;
  highProjectedPercent: number | null;
  criticalProjectedPercent: number | null;
  severity: RiskSeverity;
}

const MIN_PACE_PERCENT = 5;

const THRESHOLDS = {
  usedFloor: { start: 33, end: 8 },
  warnProjected: { start: 260, end: 120 },
  highProjected: { start: 320, end: 145 },
  criticalProjected: { start: 400, end: 170 },
};

function interpolate(start: number, end: number, progress: number): number {
  const clampedProgress = Math.max(0, Math.min(1, progress));
  return start + (end - start) * clampedProgress;
}

export function safePercent(used: number, limit: number): number {
  if (!Number.isFinite(used) || !Number.isFinite(limit) || limit <= 0) return 0;
  return Math.max(0, Math.min(100, (used / limit) * 100));
}

export function parseCurrency(value: string): number {
  const n = Number(value.replace(/[^0-9.-]/g, ""));
  return Number.isFinite(n) ? n : 0;
}

export function toWindows(quotas: QuotasResponse): QuotaWindow[] {
  const windows: QuotaWindow[] = [];

  if (quotas.weeklyTokenLimit) {
    const { weeklyTokenLimit } = quotas;
    const limitValue = parseCurrency(weeklyTokenLimit.maxCredits);
    const remainingValue = parseCurrency(weeklyTokenLimit.remainingCredits);
    windows.push({
      id: "weeklyTokenLimit",
      label: "Credits / week",
      usedPercent: Math.max(0, Math.min(100, 100 - weeklyTokenLimit.percentRemaining)),
      resetsAt: new Date(weeklyTokenLimit.nextRegenAt),
      windowSeconds: 24 * 60 * 60,
      usedValue: limitValue - remainingValue,
      limitValue,
      isCurrency: true,
      showPace: false,
      nextAmount: `+${weeklyTokenLimit.nextRegenCredits}`,
      nextLabel: "Next regen",
    });
  }

  if (quotas.rollingFiveHourLimit && quotas.rollingFiveHourLimit.max > 0) {
    const { rollingFiveHourLimit } = quotas;
    const used = rollingFiveHourLimit.max - rollingFiveHourLimit.remaining;
    const tickAmount = rollingFiveHourLimit.tickPercent * rollingFiveHourLimit.max;
    windows.push({
      id: "rollingFiveHourLimit",
      label: "Requests / 5h",
      usedPercent: safePercent(used, rollingFiveHourLimit.max),
      resetsAt: new Date(rollingFiveHourLimit.nextTickAt),
      windowSeconds: 5 * 60 * 60,
      usedValue: Math.round(used),
      limitValue: rollingFiveHourLimit.max,
      showPace: false,
      limited: rollingFiveHourLimit.limited,
      nextAmount: `+${tickAmount.toFixed(1)}`,
      nextLabel: "Next tick",
    });
  }

  if (quotas.search?.hourly?.limit && quotas.search.hourly.limit > 0) {
    const { hourly } = quotas.search;
    windows.push({
      id: "search.hourly",
      label: "Search / hour",
      usedPercent: safePercent(hourly.requests, hourly.limit),
      resetsAt: new Date(hourly.renewsAt),
      windowSeconds: 60 * 60,
      usedValue: hourly.requests,
      limitValue: hourly.limit,
      showPace: true,
      paceScale: 1,
      nextLabel: "Resets",
    });
  }

  if (quotas.freeToolCalls?.limit && quotas.freeToolCalls.limit > 0) {
    windows.push({
      id: "freeToolCalls",
      label: "Free Tool Calls / day",
      usedPercent: safePercent(quotas.freeToolCalls.requests, quotas.freeToolCalls.limit),
      resetsAt: new Date(quotas.freeToolCalls.renewsAt),
      windowSeconds: 24 * 60 * 60,
      usedValue: quotas.freeToolCalls.requests,
      limitValue: quotas.freeToolCalls.limit,
      showPace: true,
      paceScale: 1,
      nextLabel: "Resets",
    });
  }

  return windows;
}

export function getPacePercent(window: QuotaWindow): number | null {
  const totalMs = window.windowSeconds * 1000;
  if (totalMs <= 0) return null;
  const remainingMs = window.resetsAt.getTime() - Date.now();
  const elapsedMs = totalMs - remainingMs;
  return Math.max(0, Math.min(100, (elapsedMs / totalMs) * 100));
}

export function getProjectedPercent(usedPercent: number, pacePercent: number | null): number {
  if (pacePercent === null) return usedPercent;
  const effectivePace = Math.max(MIN_PACE_PERCENT, pacePercent);
  return Math.max(0, (usedPercent / effectivePace) * 100);
}

interface SeverityThresholds {
  readonly warn: number;
  readonly high: number;
  readonly critical: number;
}

const FIXED_THRESHOLDS: SeverityThresholds = { warn: 80, high: 90, critical: 100 };

function severityFor(projectedPercent: number, thresholds: SeverityThresholds): RiskSeverity {
  if (projectedPercent >= thresholds.critical) return "critical";
  if (projectedPercent >= thresholds.high) return "high";
  if (projectedPercent >= thresholds.warn) return "warning";
  return "none";
}

interface UnpacedOutlook {
  readonly projectedPercent: number;
  readonly projectionHorizonMs: number | null;
  readonly timeToEmptyMs: number | null;
  readonly severity: RiskSeverity;
}

function unpacedOutlook(
  window: QuotaWindow,
  projectedPercent: number,
  projection: ProjectionHint | undefined,
): UnpacedOutlook {
  const flat = { projectedPercent, projectionHorizonMs: null, timeToEmptyMs: null };
  if (window.limited) return { ...flat, severity: "critical" };
  if (!projection) return { ...flat, severity: severityFor(projectedPercent, FIXED_THRESHOLDS) };
  if (projection.kind === "stable") return { ...flat, severity: "none" };
  return {
    projectedPercent: projection.usedPercent,
    projectionHorizonMs: projection.horizonMs,
    timeToEmptyMs: projection.timeToEmptyMs ?? null,
    severity: severityFor(projection.usedPercent, FIXED_THRESHOLDS),
  };
}

function pacedThresholds(progress: number): SeverityThresholds & { readonly usedFloor: number } {
  return {
    usedFloor: interpolate(THRESHOLDS.usedFloor.start, THRESHOLDS.usedFloor.end, progress),
    warn: interpolate(THRESHOLDS.warnProjected.start, THRESHOLDS.warnProjected.end, progress),
    high: interpolate(THRESHOLDS.highProjected.start, THRESHOLDS.highProjected.end, progress),
    critical: interpolate(
      THRESHOLDS.criticalProjected.start,
      THRESHOLDS.criticalProjected.end,
      progress,
    ),
  };
}

function pacedSeverity(
  window: QuotaWindow,
  projectedPercent: number,
  thresholds: SeverityThresholds & { readonly usedFloor: number },
): RiskSeverity {
  if (window.limited) return "critical";
  if (window.usedPercent < thresholds.usedFloor) return "none";
  return severityFor(projectedPercent, thresholds);
}

export function assessWindow(window: QuotaWindow, projection?: ProjectionHint): RiskAssessment {
  const rawPace = window.showPace ? getPacePercent(window) : null;
  const pacePercent = rawPace !== null ? rawPace * (window.paceScale ?? 1) : null;
  const projectedPercent = getProjectedPercent(window.usedPercent, pacePercent);
  const progress = pacePercent !== null ? pacePercent / 100 : null;
  const base: WindowProjection = {
    pacePercent,
    progress,
    projectedPercent,
    projectionHorizonMs: null,
    timeToEmptyMs: null,
    usedPercent: window.usedPercent,
  };

  if (progress === null) {
    const outlook = unpacedOutlook(window, projectedPercent, projection);
    return {
      ...base,
      projectedPercent: outlook.projectedPercent,
      projectionHorizonMs: outlook.projectionHorizonMs,
      timeToEmptyMs: outlook.timeToEmptyMs,
      usedFloorPercent: null,
      warnProjectedPercent: FIXED_THRESHOLDS.warn,
      highProjectedPercent: FIXED_THRESHOLDS.high,
      criticalProjectedPercent: FIXED_THRESHOLDS.critical,
      severity: outlook.severity,
    };
  }

  const thresholds = pacedThresholds(progress);
  return {
    ...base,
    usedFloorPercent: thresholds.usedFloor,
    warnProjectedPercent: thresholds.warn,
    highProjectedPercent: thresholds.high,
    criticalProjectedPercent: thresholds.critical,
    severity: pacedSeverity(window, projectedPercent, thresholds),
  };
}

export function formatTimeRemaining(date: Date): string {
  const ms = date.getTime() - Date.now();
  if (ms <= 0) return "now";
  const totalMins = Math.ceil(ms / (1000 * 60));
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (hours >= 1) return mins > 0 ? `${hours}h${mins}m` : `${hours}h`;
  const totalSecs = Math.ceil(ms / 1000);
  return totalMins >= 1 ? `${totalMins}m` : `${totalSecs}s`;
}

const SEVERITY_COLORS = {
  critical: "error",
  high: "error",
  warning: "warning",
  none: "success",
} satisfies Record<RiskSeverity, "success" | "warning" | "error">;

export function getSeverityColor(severity: RiskSeverity): "success" | "warning" | "error" {
  return SEVERITY_COLORS[severity];
}
