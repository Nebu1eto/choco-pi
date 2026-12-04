import {
  isJsonObject,
  isNumber,
  isString,
  type JsonObject,
  type JsonValue,
} from "../../src/json.ts";
import {
  distance,
  inside,
  pointOf,
  rectJson,
  rectOf,
  screenContaining,
  type Check,
  type Point,
  type Rect,
  type Screen,
} from "./displays-score.ts";

export const TIP_TOLERANCE = 1.5;
export const FOREIGN_DISTANCE = 3;
export const LEGACY_TIP_OFFSET = 13.24 / Math.SQRT2;

export interface CursorReport {
  session: string | null;
  windowId: number | null;
  windowNumber: number | null;
  displayId: number | null;
  target: Point | undefined;
  points: Point[];
  tip: Point | undefined;
  animating: boolean;
  fading: boolean;
  visible: boolean;
  paletteIndex: number | null;
  windowServerBounds: Rect | undefined;
  windowServerOnscreen: boolean | null;
  windowBelow: number | null;
  issuedAt: number | null;
  drawnAt: number | null;
  arrivedAt: number | null;
  capture?: { tip?: Point; bodyTopLeft?: Point; error?: string };
}

export interface HistoryEvent {
  kind: string;
  reason: string | null;
  session: string;
  windowId: number;
  at: number;
}

export interface CursorStateReport {
  legacy: boolean;
  now: number | null;
  cursors: CursorReport[];
  history: HistoryEvent[];
  dropped: Record<string, number>;
  idleMs: number | null;
  fadeMs: number | null;
  livenessMs: number | null;
}

function flag(value: JsonValue | undefined): boolean | null {
  if (value === true || value === false) return value;
  return null;
}

function numberOr(value: JsonValue | undefined): number | null {
  return isNumber(value) ? value : null;
}

function parseCapture(
  value: JsonValue | undefined,
  display: Rect | undefined,
): CursorReport["capture"] {
  if (!isJsonObject(value)) return undefined;
  const bounds = rectOf(value.bounds);
  return {
    tip: pointOf(value.tip),
    bodyTopLeft:
      bounds && display ? { x: bounds.x + display.x, y: bounds.y + display.y } : undefined,
    error: isString(value.error) ? value.error : undefined,
  };
}

function parseHistory(raw: JsonValue | undefined): HistoryEvent[] {
  const history: HistoryEvent[] = [];
  for (const row of Array.isArray(raw) ? raw : []) {
    if (!isJsonObject(row) || !isString(row.kind) || !isNumber(row.at)) continue;
    history.push({
      kind: row.kind,
      reason: isString(row.reason) ? row.reason : null,
      session: isString(row.session) ? row.session : "",
      windowId: isNumber(row.windowId) ? row.windowId : 0,
      at: row.at,
    });
  }
  return history;
}

function parseDropped(raw: JsonValue | undefined): CursorStateReport["dropped"] {
  const dropped: CursorStateReport["dropped"] = {};
  if (isJsonObject(raw))
    for (const [reason, count] of Object.entries(raw)) if (isNumber(count)) dropped[reason] = count;
  return dropped;
}

function parseCursorEntry(entry: JsonObject): CursorReport {
  const display = rectOf(entry.displayBounds);
  return {
    session: isString(entry.session) ? entry.session : "",
    windowId: numberOr(entry.windowId),
    windowNumber: numberOr(entry.windowNumber),
    displayId: numberOr(entry.displayId),
    target: pointOf(entry.target),
    points: (Array.isArray(entry.points) ? entry.points : [])
      .map((point) => pointOf(point))
      .filter((point): point is Point => point !== undefined),
    tip: pointOf(entry.tip),
    animating: entry.animating === true,
    fading: entry.fading === true,
    visible: entry.visible === true,
    paletteIndex: numberOr(entry.paletteIndex),
    windowServerBounds: rectOf(entry.windowServerBounds),
    windowServerOnscreen: flag(entry.windowServerOnscreen),
    windowBelow: numberOr(entry.windowBelow),
    issuedAt: numberOr(entry.issuedAt),
    drawnAt: numberOr(entry.drawnAt),
    arrivedAt: numberOr(entry.arrivedAt),
    capture: parseCapture(entry.capture, display),
  };
}

function legacyTip(position: Point | undefined, display: Rect): Point | undefined {
  if (!position) return undefined;
  return {
    x: display.x + position.x - LEGACY_TIP_OFFSET,
    y: display.y + position.y - LEGACY_TIP_OFFSET,
  };
}

function parseLegacyCursors(result: JsonObject): CursorReport[] {
  const overlay = isJsonObject(result.overlay) ? result.overlay : undefined;
  const pointer = isJsonObject(result.pointer) ? result.pointer : undefined;
  const display = overlay ? rectOf(overlay.displayBounds) : undefined;
  if (!overlay || !display || !pointer) return [];
  const target = pointOf(pointer.target);
  return [
    {
      session: null,
      windowId: null,
      windowNumber: numberOr(overlay.windowNumber),
      displayId: numberOr(overlay.displayId),
      target,
      points: target ? [target] : [],
      tip: legacyTip(pointOf(pointer.position), display),
      animating: pointer.animating === true,
      fading: false,
      visible: overlay.visible === true,
      paletteIndex: null,
      windowServerBounds: rectOf(overlay.windowServerBounds),
      windowServerOnscreen: flag(overlay.windowServerOnscreen),
      windowBelow: null,
      issuedAt: null,
      drawnAt: null,
      arrivedAt: null,
      capture: parseCapture(result.capture, display),
    },
  ];
}

export function parseCursorReport(result: JsonValue | undefined): CursorStateReport | undefined {
  if (!isJsonObject(result) || result.supported !== true) return undefined;
  const base = {
    now: numberOr(result.now),
    history: parseHistory(result.history),
    dropped: parseDropped(result.dropped),
    idleMs: numberOr(result.idleMs),
    fadeMs: numberOr(result.fadeMs),
    livenessMs: numberOr(result.livenessMs),
  };
  if (Array.isArray(result.cursors)) {
    const cursors = result.cursors.filter(isJsonObject).map(parseCursorEntry);
    return { legacy: false, cursors, ...base };
  }
  return { legacy: true, cursors: parseLegacyCursors(result), ...base };
}

export interface Acted {
  session: string;
  label: string;
  windowId: number;
  point: Point;
  path?: Point[];
  received?: Point;
  draws: boolean;
}

function pointJson(point: Point | undefined): JsonObject | null {
  return point ? { x: point.x, y: point.y } : null;
}

export function cursorOf(report: CursorStateReport, acted: Acted): CursorReport | undefined {
  if (report.legacy) {
    const only = report.cursors[0];
    return only?.target && distance(only.target, acted.point) <= 0.5 ? only : undefined;
  }
  return report.cursors.find(
    (cursor) => cursor.session === acted.session && cursor.windowId === acted.windowId,
  );
}

function pixelTipOk(
  cursor: CursorReport | undefined,
  legacy: boolean,
  errors: { pixel: number | null; bodyCorner: number | null },
): boolean | null {
  if (cursor?.capture === undefined) return null;
  if (cursor.capture.error !== undefined) return false;
  const error = legacy ? errors.bodyCorner : errors.pixel;
  return error !== null && error <= TIP_TOLERANCE;
}

function dragPathCheck(
  prefix: string,
  path: Point[],
  cursor: CursorReport | undefined,
  legacy: boolean,
): Check {
  return {
    name: prefix + "_drag_path",
    ok:
      cursor !== undefined &&
      (legacy ||
        (cursor.points.length === path.length &&
          cursor.points.every((point, index) => distance(point, path[index]) <= 0.5))),
    detail: {
      drawn: (cursor?.points ?? []).map((point) => ({ ...point })),
      path: path.map((point) => ({ ...point })),
    },
  };
}

function displayCheck(
  prefix: string,
  cursor: CursorReport | undefined,
  screen: Screen | undefined,
): Check {
  const bounds = cursor?.windowServerBounds;
  return {
    name: prefix + "_display",
    ok:
      cursor !== undefined &&
      screen !== undefined &&
      cursor.displayId === screen.id &&
      bounds !== undefined &&
      inside(bounds, screen.bounds) &&
      cursor.windowServerOnscreen === true,
    detail: {
      displayId: cursor?.displayId ?? null,
      expected: screen?.id ?? null,
      windowServerBounds: bounds ? rectJson(bounds) : null,
      onscreen: cursor?.windowServerOnscreen ?? null,
    },
  };
}

interface TipErrors {
  tip: number | null;
  pixel: number | null;
  bodyCorner: number | null;
}

function tipErrors(cursor: CursorReport | undefined, reference: Point): TipErrors {
  const capture = cursor?.capture;
  return {
    tip: cursor?.tip ? distance(cursor.tip, reference) : null,
    pixel: capture?.tip ? distance(capture.tip, reference) : null,
    bodyCorner: capture?.bodyTopLeft ? distance(capture.bodyTopLeft, reference) : null,
  };
}

function pixelTipCheck(
  prefix: string,
  cursor: CursorReport | undefined,
  reference: Point,
  context: { legacy: boolean; errors: TipErrors },
): Check {
  const capture = cursor?.capture;
  return {
    name: prefix + "_pixel_tip",
    ok: pixelTipOk(cursor, context.legacy, context.errors),
    detail: {
      pixelTip: pointJson(capture?.tip),
      bodyTopLeft: pointJson(capture?.bodyTopLeft),
      reference: pointJson(reference),
      error: context.errors.pixel,
      bodyCornerError: context.errors.bodyCorner,
      captureError: capture?.error ?? null,
    },
  };
}

function targetCheck(prefix: string, entry: Acted, cursor: CursorReport | undefined): Check {
  return {
    name: prefix + "_target",
    ok: cursor?.target !== undefined && distance(cursor.target, entry.point) <= 0.5,
    detail: {
      target: pointJson(cursor?.target),
      point: pointJson(entry.point),
      received: pointJson(entry.received),
    },
  };
}

function orderedAboveCheck(
  prefix: string,
  entry: Acted,
  cursor: CursorReport | undefined,
  legacy: boolean,
): Check {
  return {
    name: prefix + "_ordered_above_target",
    ok: legacy ? null : cursor !== undefined && cursor.windowBelow === entry.windowId,
    detail: { windowBelow: cursor?.windowBelow ?? null, target: entry.windowId },
  };
}

function cursorChecks(
  prefix: string,
  entry: Acted,
  cursor: CursorReport | undefined,
  context: { legacy: boolean; screens: Screen[] },
): Check[] {
  const reference = entry.received ?? entry.point;
  const errors = tipErrors(cursor, reference);
  const checks: Check[] = [targetCheck(prefix, entry, cursor)];
  if (entry.path) checks.push(dragPathCheck(prefix, entry.path, cursor, context.legacy));
  checks.push(
    {
      name: prefix + "_tip",
      ok: errors.tip !== null && errors.tip <= TIP_TOLERANCE,
      detail: { tip: pointJson(cursor?.tip), reference: pointJson(reference), error: errors.tip },
    },
    pixelTipCheck(prefix, cursor, reference, { legacy: context.legacy, errors }),
    displayCheck(prefix, cursor, screenContaining(entry.point, context.screens)),
    orderedAboveCheck(prefix, entry, cursor, context.legacy),
  );
  return checks;
}

export function scoreSettled(
  name: string,
  acted: Acted[],
  report: CursorStateReport | undefined,
  screens: Screen[],
): Check[] {
  if (!report)
    return [
      { name: name + "_state", ok: null, detail: { reason: "agentCursorState unsupported" } },
    ];
  const drawing = acted.filter((entry) => entry.draws);
  const found = drawing.map((entry) => ({ entry, cursor: cursorOf(report, entry) }));
  const checks: Check[] = [
    {
      name: name + "_cursors_concurrent",
      ok:
        found.every(({ cursor }) => cursor !== undefined) &&
        (report.legacy ? drawing.length <= 1 : true),
      detail: {
        expected: drawing.length,
        present: found.filter(({ cursor }) => cursor !== undefined).length,
        legacy: report.legacy,
        reported: report.cursors.length,
      },
    },
  ];
  const context = { legacy: report.legacy, screens };
  for (const { entry, cursor } of found)
    checks.push(...cursorChecks(name + "_" + entry.label, entry, cursor, context));
  return checks;
}

function foreignSightings(cursor: CursorReport, drawing: Acted[]): JsonObject[] {
  if (cursor.animating) return [];
  return drawing.flatMap((other) => {
    if (other.session === cursor.session) return [];
    const atTarget = cursor.target !== undefined && distance(cursor.target, other.point) <= 0.5;
    const atTip = cursor.tip !== undefined && distance(cursor.tip, other.point) <= FOREIGN_DISTANCE;
    if (!atTarget && !atTip) return [];
    return [{ session: cursor.session, at: pointJson(cursor.tip), other: other.session }];
  });
}

export function scoreSamples(name: string, acted: Acted[], samples: CursorStateReport[]): Check[] {
  const drawing = acted.filter((entry) => entry.draws);
  let most = 0;
  const foreign: JsonObject[] = [];
  for (const sample of samples) {
    const ours = sample.cursors.filter((cursor) =>
      sample.legacy ? true : drawing.some((entry) => entry.session === cursor.session),
    );
    most = Math.max(most, ours.filter((cursor) => cursor.visible).length);
    if (sample.legacy) continue;
    for (const cursor of ours) foreign.push(...foreignSightings(cursor, drawing));
  }
  return [
    {
      name: name + "_max_simultaneous",
      ok: samples.length === 0 ? null : most >= drawing.length,
      detail: { most, expected: drawing.length, samples: samples.length },
    },
    {
      name: name + "_never_at_other_session",
      ok: samples.length === 0 ? null : foreign.length === 0,
      detail: { violations: foreign.slice(0, 10), count: foreign.length },
    },
  ];
}

export function scorePointer(
  samples: { x: number; y: number; ts: number }[],
  actedPoints: Point[],
  window: { from: number; to: number },
): Check {
  const during = samples.filter((sample) => sample.ts >= window.from && sample.ts <= window.to);
  const atActed = during.filter((sample) =>
    actedPoints.some((point) => distance(sample, point) <= 2),
  );
  return {
    name: "real_pointer_untouched",
    ok: atActed.length === 0,
    detail: {
      changesDuringRun: during.length,
      atActedPoints: atActed.slice(0, 10).map((sample) => ({ ...sample })),
      note: "changes away from acted points are the user's own moves",
    },
  };
}

export function percentile(values: number[], fraction: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))];
}
