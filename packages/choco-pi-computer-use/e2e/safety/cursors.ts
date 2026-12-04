import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  isJsonObject,
  isNumber,
  isString,
  type JsonObject,
  type JsonValue,
} from "../../src/json.ts";
import { unregisterFixture } from "../desktop.ts";
import { buildFixture } from "../fixture/build.ts";
import { decodeSuccessfulLook, preflightProblemText, runnerPreflight } from "./runner-checks.ts";
import {
  centre,
  distance,
  inside,
  parseOwnerWindows,
  parseScreens,
  pointOf,
  rectJson,
  rectOf,
  type Check,
  type Point,
  type Rect,
  type Screen,
} from "./displays-score.ts";
import {
  cursorOf,
  parseCursorReport,
  percentile,
  scorePointer,
  scoreSamples,
  scoreSettled,
  type Acted,
  type CursorStateReport,
} from "./cursors-score.ts";
import { FixtureSet, frontApp, sweepFixtureProcesses, type FrontApp } from "./fixtures.ts";
import { checkHelper } from "./scenarios.ts";
import { RequestLog, Wire, WireError } from "./wire.ts";

type Kind = "click" | "click_ref" | "scroll" | "drag" | "move" | "press_ax" | "scroll_std";
const KINDS: Kind[] = ["click", "click_ref", "scroll", "drag", "move", "press_ax", "scroll_std"];

interface Options {
  helperApp: string;
  helperSocket: string;
  out: string;
  clients: number;
  displays: number[];
  reps: number;
  kinds: Kind[];
  offSpace: boolean;
}

class ArgumentError extends Error {}
class FrontChanged extends Error {}

const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const MAIN_TITLE = "CU Fixture Target";
const EXTENDED = { policy: "background", backgroundDelivery: "extended" };
const STANDARD = { policy: "background" };
const SLOTS: Point[] = [
  { x: -540, y: -600 },
  { x: 180, y: -600 },
  { x: -540, y: -60 },
  { x: 180, y: -60 },
];
const OBSERVER_SLOT: Point = { x: 850, y: -60 };
const MAIN_OFFSET: Point = { x: 560, y: 657 };
const QUIT_BOUND_MS = 1_000;
const RELEASE_BOUND_MS = 600;

function isKind(value: string): value is Kind {
  return KINDS.some((kind) => kind === value);
}

function parseKinds(kindsArg: string | undefined): Kind[] {
  const kinds: Kind[] = [];
  for (const raw of kindsArg ? kindsArg.split(",") : KINDS) {
    const kind = raw.trim();
    if (!isKind(kind))
      throw new ArgumentError("unknown kind " + kind + " (" + KINDS.join(",") + ")");
    kinds.push(kind);
  }
  return kinds;
}

function parse(argv: string[]): Options {
  const value = (flag: string): string | undefined => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const helperApp = value("--helper-app");
  const helperSocket = value("--helper-socket");
  const out = value("--out");
  const listed = value("--displays");
  if (!helperApp || !helperSocket || !out || !listed)
    throw new ArgumentError(
      "usage: cursors.ts --helper-app <app> --helper-socket <socket> --out <dir> --displays <id,id> [--clients <n>] [--reps <n>] [--kinds <k,k>] [--off-space]",
    );
  const displays = listed.split(",").map((id) => Number(id.trim()));
  if (displays.some((id) => !Number.isSafeInteger(id)))
    throw new ArgumentError("--displays takes comma-separated display ids");
  const clients = Number(value("--clients") ?? "2");
  if (!Number.isSafeInteger(clients) || clients < 1 || clients > SLOTS.length * displays.length)
    throw new ArgumentError("--clients takes 1 to " + SLOTS.length * displays.length + " here");
  const reps = Number(value("--reps") ?? "1");
  if (!Number.isSafeInteger(reps) || reps < 1)
    throw new ArgumentError("--reps takes a positive integer");
  const kinds = parseKinds(value("--kinds"));
  return {
    helperApp: resolve(helperApp),
    helperSocket: resolve(helperSocket),
    out: resolve(out),
    clients,
    displays,
    reps,
    kinds,
    offSpace: argv.includes("--off-space"),
  };
}

interface Look {
  lookId: string;
  windowId: number;
  outline: JsonObject;
  frame: Rect;
  imageWidth: number;
  imageHeight: number;
}

function findNode(node: JsonObject, identifier: string): JsonObject | undefined {
  if (node.identifier === identifier) return node;
  for (const child of Array.isArray(node.children) ? node.children : []) {
    if (!isJsonObject(child)) continue;
    const found = findNode(child, identifier);
    if (found) return found;
  }
  return undefined;
}

function imagePoint(view: Look, point: Point): JsonObject {
  return {
    x: ((point.x - view.frame.x) / view.frame.w) * view.imageWidth,
    y: ((point.y - view.frame.y) / view.frame.h) * view.imageHeight,
  };
}

interface Target {
  label: string;
  screen: Screen;
  wire: Wire;
  pid: number;
  views: Record<string, Rect>;
  window: Rect;
}

interface Sample {
  at: number;
  report: CursorStateReport;
}

function parseCursorLook(reply: JsonObject, label: string, windowId: number): Look {
  const look = decodeSuccessfulLook(reply);
  if (!look)
    throw new Error("look " + label + ": " + JSON.stringify(reply.error ?? "invalid reply"));
  return {
    lookId: look.lookId,
    windowId,
    outline: look.outline,
    frame: look.frame,
    imageWidth: look.imageWidth,
    imageHeight: look.imageHeight,
  };
}

class Run {
  readonly probe: Wire;
  readonly fixtures: FixtureSet;
  readonly frontBefore: FrontApp | undefined;
  readonly helperPid: number;
  readonly screens: Screen[];
  readonly actedPoints: Point[] = [];
  private ownerSeq = 0;
  private spacesSeq = 0;
  spacesBaseline: string | undefined;

  constructor(
    probe: Wire,
    fixtures: FixtureSet,
    frontBefore: FrontApp | undefined,
    helperPid: number,
    screens: Screen[],
  ) {
    this.probe = probe;
    this.fixtures = fixtures;
    this.frontBefore = frontBefore;
    this.helperPid = helperPid;
    this.screens = screens;
  }

  async guardFront(when: string): Promise<void> {
    const front = await frontApp();
    if (front?.pid !== this.frontBefore?.pid)
      throw new FrontChanged(
        "frontmost app changed " +
          when +
          ": pid " +
          String(this.frontBefore?.pid) +
          " -> " +
          String(front?.pid) +
          " (" +
          (front?.bundleId ?? "unknown") +
          ")",
      );
    const spaces = await this.spaces();
    if (this.spacesBaseline === undefined) this.spacesBaseline = spaces;
    else if (spaces !== undefined && spaces !== this.spacesBaseline)
      throw new FrontChanged("a display's Spaces changed " + when + ": " + spaces);
  }

  async spaces(): Promise<string | undefined> {
    if (!this.fixtures.instances.has("obs")) return undefined;
    const seq = ++this.spacesSeq;
    await this.fixtures.trigger(".cu-spaces-obs", seq + "\n");
    const row = await this.fixtures.waitFor(
      "obs",
      (entry) => entry.event === "spaces" && entry.seq === seq,
      3_000,
    );
    return row ? JSON.stringify(row.displays ?? null) : undefined;
  }

  async state(capture = false): Promise<CursorStateReport | undefined> {
    const { reply } = await this.probe.send("agentCursorState", capture ? { capture: true } : {}, {
      timeoutMs: 10_000,
    });
    return parseCursorReport(reply.result);
  }

  async look(target: Target): Promise<Look> {
    const listed = await target.wire.send("listWindows", { pid: target.pid });
    const windows = Array.isArray(listed.reply.result) ? listed.reply.result : [];
    const window = windows.find((entry) => isJsonObject(entry) && entry.title === MAIN_TITLE);
    if (!isJsonObject(window) || !isNumber(window.windowId))
      throw new Error("window not found: " + target.label);
    const { reply } = await target.wire.send("look", {
      windowId: window.windowId,
      includeImage: true,
      readText: "never",
    });
    return parseCursorLook(reply, target.label, window.windowId);
  }

  async act(target: Target, fields: JsonObject): Promise<JsonObject> {
    try {
      const { reply } = await target.wire.send(
        "act",
        { ...target.wire.actEnvelope(), pid: target.pid, ...fields },
        { timeoutMs: 20_000 },
      );
      return reply;
    } catch (error) {
      if (error instanceof WireError) return { ok: false, transportError: error.message };
      throw error;
    }
  }

  async ownerWindows(label: string): Promise<JsonObject | undefined> {
    const seq = ++this.ownerSeq;
    await this.fixtures.trigger(".cu-owner-windows-" + label, this.helperPid + " " + seq + "\n");
    return this.fixtures.waitFor(
      label,
      (row) => row.event === "ownerWindows" && row.seq === seq,
      3_000,
    );
  }

  async rowAfter(
    label: string,
    since: number,
    match: (row: JsonObject) => boolean,
    ms = 3_000,
  ): Promise<JsonObject | undefined> {
    return this.fixtures.waitFor(
      label,
      (row) => isNumber(row.ts) && row.ts >= since && match(row),
      ms,
    );
  }
}

function replyCheck(name: string, reply: JsonObject): Check {
  const result = isJsonObject(reply.result) ? reply.result : undefined;
  const outcome = result && isString(result.outcome) ? result.outcome : null;
  return {
    name,
    ok: reply.ok === true && outcome !== "didnt",
    detail: {
      ok: reply.ok ?? null,
      outcome,
      error: reply.error ?? null,
      transportError: reply.transportError ?? null,
    },
  };
}

function jitter(rep: number, index: number): Point {
  return { x: (((rep * 7 + index * 3) % 5) - 2) * 9.3, y: (((rep * 5 + index * 2) % 5) - 2) * 7.1 };
}

interface Planned {
  fields: JsonObject;
  point: Point;
  path?: Point[];
  draws: boolean;
  received: (since: number) => Promise<Point | undefined>;
}

interface PlanContext {
  run: Run;
  target: Target;
  view: Look;
  kind: Kind;
  rep: number;
  offset: Point;
}

function jittered(context: PlanContext, rect: Rect | undefined): Point | undefined {
  if (!rect) return undefined;
  const middle = centre(rect);
  return { x: middle.x + context.offset.x, y: middle.y + context.offset.y };
}

function arrival(
  context: PlanContext,
  event: string,
  extra?: (row: JsonObject) => boolean,
): (since: number) => Promise<Point | undefined> {
  return async (since) =>
    pointOf(
      (
        await context.run.rowAfter(
          context.target.label,
          since,
          (entry) => entry.event === event && (extra ? extra(entry) : true),
        )
      )?.at,
    );
}

function planClick(context: PlanContext): Planned | undefined {
  const { view } = context;
  const custom = jittered(context, context.target.views.customView);
  if (!custom) return undefined;
  return {
    fields: {
      lookId: view.lookId,
      ...EXTENDED,
      action: "click",
      target: imagePoint(view, custom),
      params: {},
    },
    point: custom,
    draws: true,
    received: arrival(context, "customHit"),
  };
}

function planClickRef(context: PlanContext): Planned | undefined {
  const { view } = context;
  const node = findNode(view.outline, "cu-custom-view");
  const frame = context.target.views.customView;
  if (!node || !isString(node.ref) || !frame) return undefined;
  return {
    fields: {
      lookId: view.lookId,
      ...EXTENDED,
      action: "click",
      target: { ref: node.ref },
      params: {},
    },
    point: centre(frame),
    draws: true,
    received: arrival(context, "customHit"),
  };
}

function planScroll(context: PlanContext): Planned | undefined {
  const { view, kind, rep } = context;
  const point = jittered(context, context.target.views.scrollView);
  if (!point) return undefined;
  return {
    fields: {
      lookId: view.lookId,
      ...(kind === "scroll" ? EXTENDED : STANDARD),
      action: "scroll",
      target: imagePoint(view, point),
      params: { scrollX: 0, scrollY: rep % 2 === 0 ? 120 : -120 },
    },
    point,
    draws: true,
    received: arrival(context, "targetScrollWheel"),
  };
}

function planDrag(context: PlanContext): Planned | undefined {
  const { view, offset } = context;
  const drag = context.target.views.dragView;
  if (!drag) return undefined;
  const y = drag.y + drag.h / 2 + offset.y;
  const from = { x: drag.x + drag.w * 0.15, y };
  const to = { x: drag.x + drag.w * 0.85 + offset.x, y: y + 6.4 };
  const path = [0, 1 / 3, 2 / 3, 1].map((step) => ({
    x: from.x + (to.x - from.x) * step,
    y: from.y + (to.y - from.y) * step,
  }));
  return {
    fields: {
      lookId: view.lookId,
      ...EXTENDED,
      action: "drag",
      target: imagePoint(view, centre(drag)),
      params: { path: path.map((point) => imagePoint(view, point)) },
    },
    point: to,
    path,
    draws: true,
    received: arrival(context, "dragUp"),
  };
}

function planMove(context: PlanContext): Planned | undefined {
  const { view } = context;
  const custom = jittered(context, context.target.views.customView);
  if (!custom) return undefined;
  return {
    fields: {
      lookId: view.lookId,
      ...EXTENDED,
      action: "moveMouse",
      target: imagePoint(view, custom),
      params: {},
    },
    point: custom,
    draws: true,
    received: arrival(context, "targetPointer", (entry) => entry.type === "moved"),
  };
}

function planPressAx(context: PlanContext): Planned | undefined {
  const { view } = context;
  const node = findNode(view.outline, "cu-increment");
  const frame = context.target.views.increment;
  if (!node || !isString(node.ref) || !frame) return undefined;
  return {
    fields: {
      lookId: view.lookId,
      ...STANDARD,
      action: "press",
      target: { ref: node.ref },
      params: {},
    },
    point: centre(frame),
    draws: true,
    received: () => Promise.resolve(undefined),
  };
}

const PLANNERS = new Map<Kind, (context: PlanContext) => Planned | undefined>([
  ["click", planClick],
  ["click_ref", planClickRef],
  ["scroll", planScroll],
  ["scroll_std", planScroll],
  ["drag", planDrag],
  ["move", planMove],
  ["press_ax", planPressAx],
]);

function plan(
  run: Run,
  target: Target,
  view: Look,
  kind: Kind,
  rep: number,
  index: number,
): Planned | undefined {
  const planner = PLANNERS.get(kind);
  return planner?.({ run, target, view, kind, rep, offset: jitter(rep, index) });
}

interface BurstResult {
  checks: Check[];
  latencies: number[];
  queueLatencies: number[];
  clientArrivals: number[];
  detail: JsonObject;
}

class CursorSampler {
  readonly samples: Sample[] = [];
  #running = true;
  readonly #loop: Promise<void>;

  constructor(run: Run) {
    this.#loop = this.#sample(run);
  }

  async #sample(run: Run): Promise<void> {
    while (this.#running) {
      const report = await run.state().catch(() => undefined);
      if (report) this.samples.push({ at: Date.now(), report });
      await pause(20);
    }
  }

  async stop(): Promise<void> {
    this.#running = false;
    await this.#loop;
  }
}

interface BurstContext {
  run: Run;
  targets: Target[];
  name: string;
  looks: Look[];
  planned: (Planned | undefined)[];
  since: number;
  sentAt: number[];
  checks: Check[];
}

async function sendBurst(context: BurstContext): Promise<JsonObject[]> {
  const { run, planned, sentAt } = context;
  return Promise.all(
    context.targets.map(async (target, index) => {
      const step = planned[index];
      if (!step) return { ok: false, skipped: "not planned" } satisfies JsonObject;
      sentAt[index] = Date.now();
      return run.act(target, step.fields);
    }),
  );
}

async function recordActed(context: BurstContext, replies: JsonObject[]): Promise<Acted[]> {
  const { run, planned, checks, name } = context;
  const acted: Acted[] = [];
  for (const [index, target] of context.targets.entries()) {
    const step = planned[index];
    checks.push(replyCheck(name + "_" + target.label + "_reply", replies[index]));
    if (!step) continue;
    run.actedPoints.push(step.point, ...(step.path ?? []));
    const received = await step.received(context.since);
    acted.push({
      session: target.wire.session.id,
      label: target.label,
      windowId: context.looks[index].windowId,
      point: step.point,
      path: step.path,
      received,
      draws: step.draws,
    });
  }
  return acted;
}

function cursorsAtRest(report: CursorStateReport | undefined, acted: Acted[]): boolean {
  return (
    report !== undefined &&
    acted.every((entry) => {
      const cursor = cursorOf(report, entry);
      return !entry.draws || (cursor !== undefined && !cursor.animating);
    })
  );
}

async function settleCursors(
  run: Run,
  acted: Acted[],
  samples: Sample[],
): Promise<CursorStateReport | undefined> {
  const until = Date.now() + 3_000;
  for (;;) {
    const report = await run.state();
    if (report) samples.push({ at: Date.now(), report });
    if (cursorsAtRest(report, acted) || Date.now() >= until) break;
    await pause(40);
  }
  await pause(60);
  return run.state(true);
}

interface BurstTimings {
  latencies: number[];
  queueLatencies: number[];
  clientArrivals: number[];
}

type CursorEntry = NonNullable<ReturnType<typeof cursorOf>>;

function arrivalLatency(cursor: CursorEntry | undefined): number | undefined {
  if (cursor?.arrivedAt === null || cursor?.arrivedAt === undefined || cursor.issuedAt === null)
    return undefined;
  return (cursor.arrivedAt - cursor.issuedAt) * 1000;
}

function drawnLatency(cursor: CursorEntry | undefined): number | undefined {
  if (cursor?.drawnAt === null || cursor?.drawnAt === undefined || cursor.issuedAt === null)
    return undefined;
  return (cursor.drawnAt - cursor.issuedAt) * 1000;
}

function restedAt(sample: Sample, entry: Acted, from: number): boolean {
  const found = cursorOf(sample.report, entry);
  return (
    sample.at >= from &&
    found !== undefined &&
    !found.animating &&
    found.target !== undefined &&
    distance(found.target, entry.point) <= 0.5
  );
}

function burstTimings(
  context: BurstContext,
  acted: Acted[],
  settled: CursorStateReport | undefined,
  samples: Sample[],
): BurstTimings {
  const { sentAt, since } = context;
  const timings: BurstTimings = { latencies: [], queueLatencies: [], clientArrivals: [] };
  for (const [index, entry] of acted.entries()) {
    const cursor = settled ? cursorOf(settled, entry) : undefined;
    const latency = arrivalLatency(cursor);
    if (latency !== undefined) timings.latencies.push(latency);
    const queued = drawnLatency(cursor);
    if (queued !== undefined) timings.queueLatencies.push(queued);
    const first = samples.find((sample) => restedAt(sample, entry, sentAt[index] ?? since));
    if (first && sentAt[index] !== undefined) timings.clientArrivals.push(first.at - sentAt[index]);
  }
  return timings;
}

function actedJson(entry: Acted): JsonObject {
  return {
    label: entry.label,
    session: entry.session,
    windowId: entry.windowId,
    point: { ...entry.point },
    received: entry.received ? { ...entry.received } : null,
  };
}

async function burst(run: Run, targets: Target[], kind: Kind, rep: number): Promise<BurstResult> {
  const name = kind + "_r" + rep;
  const checks: Check[] = [];
  const looks = await Promise.all(targets.map((target) => run.look(target)));
  const planned = targets.map((target, index) => plan(run, target, looks[index], kind, rep, index));
  const context: BurstContext = {
    run,
    targets,
    name,
    looks,
    planned,
    since: Date.now(),
    sentAt: [],
    checks,
  };
  const sampler = new CursorSampler(run);
  const replies = await sendBurst(context);
  await sampler.stop();
  const { samples } = sampler;
  const acted = await recordActed(context, replies);
  const settled = await settleCursors(run, acted, samples);
  checks.push(...scoreSettled(name, acted, settled, run.screens));
  checks.push(
    ...scoreSamples(
      name,
      acted,
      samples.map((sample) => sample.report),
    ),
  );
  const timings = burstTimings(context, acted, settled, samples);
  await run.guardFront("after " + name);
  return {
    checks,
    ...timings,
    detail: {
      kind,
      rep,
      samples: samples.length,
      acted: acted.map(actedJson),
      settledCursors: settled ? settled.cursors.length : null,
      latencyMs: timings.latencies,
      queueLatencyMs: timings.queueLatencies,
      clientArrivalMs: timings.clientArrivals,
    },
  };
}

function verdictOf(checks: Check[]): "PASS" | "FAIL" {
  return checks.some((check) => check.ok === false) ? "FAIL" : "PASS";
}

function stats(values: number[]): JsonObject {
  return {
    count: values.length,
    median: percentile(values, 0.5),
    p90: percentile(values, 0.9),
    max: values.length ? Math.max(...values) : null,
  };
}

async function waitUntil(
  predicate: () => Promise<boolean>,
  ms: number,
  step = 50,
): Promise<number | null> {
  const start = Date.now();
  for (;;) {
    if (await predicate()) return Date.now() - start;
    if (Date.now() - start >= ms) return null;
    await pause(step);
  }
}

function ownCursors(report: CursorStateReport | undefined, session: string): number {
  return report
    ? report.cursors.filter(
        (cursor) => cursor.session === session || (report.legacy && cursor.visible),
      ).length
    : 0;
}

async function checkReleasedSession(run: Run, targets: Target[], checks: Check[]): Promise<void> {
  const released = targets[0].wire;
  const start = Date.now();
  await released.send("release", { session: { ...released.session } });
  const gone = await waitUntil(
    async () => ownCursors(await run.state(), released.session.id) === 0,
    RELEASE_BOUND_MS + 1_000,
  );
  const after = await run.state();
  checks.push({
    name: "released_session_cursor_removed",
    ok:
      gone !== null &&
      Date.now() - start <= RELEASE_BOUND_MS + 1_000 &&
      (gone ?? Infinity) <= RELEASE_BOUND_MS,
    detail: { removedAfterMs: gone, boundMs: RELEASE_BOUND_MS },
  });
  checks.push({
    name: "released_session_others_kept",
    ok: targets.slice(1).every((target) => ownCursors(after, target.wire.session.id) >= 1),
    detail: { remaining: after ? after.cursors.length : null },
  });
  await released.send("claim", { session: { ...released.session } });
}

function createdAfter(
  report: CursorStateReport | undefined,
  windowId: number | null,
  helperNow: number | null,
): CursorStateReport["history"] {
  return (report?.history ?? []).filter(
    (event) =>
      event.kind === "created" &&
      windowId !== null &&
      event.windowId === windowId &&
      helperNow !== null &&
      event.at > helperNow,
  );
}

async function checkQuitTarget(run: Run, quitting: Target, checks: Check[]): Promise<void> {
  const before = await run.state();
  const windowId =
    before?.cursors.find((cursor) => cursor.session === quitting.wire.session.id)?.windowId ?? null;
  const quitAt = Date.now();
  const helperNow = before?.now ?? null;
  process.kill(quitting.pid, "SIGTERM");
  const gone = await waitUntil(
    async () => ownCursors(await run.state(), quitting.wire.session.id) === 0,
    QUIT_BOUND_MS + 2_000,
  );
  const after = await run.state();
  const lateCreates = createdAfter(after, windowId, helperNow);
  checks.push({
    name: "quit_target_cursor_removed",
    ok: gone !== null && gone <= QUIT_BOUND_MS,
    detail: {
      removedAfterMs: gone,
      boundMs: QUIT_BOUND_MS,
      sinceQuitMs: Date.now() - quitAt,
      windowId,
    },
  });
  checks.push({
    name: "no_cursor_created_after_target_gone",
    ok: after?.legacy ? null : lateCreates.length === 0,
    detail: { lateCreates: lateCreates.map((event) => ({ ...event })) },
  });
}

interface IdleWindow {
  idleMs: number;
  fadeMs: number;
}

async function checkIdleFade(
  run: Run,
  live: Target[],
  idle: IdleWindow,
  checks: Check[],
): Promise<void> {
  const { idleMs, fadeMs } = idle;
  await burst(run, live, "click", 97);
  const idleFrom = Date.now();
  const allGone = await waitUntil(
    async () => {
      const report = await run.state();
      return report?.cursors.length === 0;
    },
    idleMs + fadeMs + 3_000,
    200,
  );
  checks.push({
    name: "idle_cursors_fade_and_go",
    ok: allGone !== null && allGone >= idleMs - 1_000 && allGone <= idleMs + fadeMs + 1_000,
    detail: {
      removedAfterMs: allGone,
      idleMs,
      boundMs: idleMs + fadeMs + 1_000,
      cursors: live.length,
      sinceBurstMs: Date.now() - idleFrom,
    },
  });
  const owner = await run.ownerWindows("obs");
  const onscreen = parseOwnerWindows(owner?.windows).filter((window) => window.onscreen);
  checks.push({
    name: "no_helper_window_on_screen_when_idle",
    ok: owner === undefined ? null : onscreen.length === 0,
    detail: {
      onscreen: onscreen.map((window) => ({
        number: window.number,
        bounds: rectJson(window.bounds),
      })),
    },
  });
}

async function checkTargetsQuit(run: Run, remaining: Target[], checks: Check[]): Promise<void> {
  await burst(run, remaining, "click", 98);
  for (const target of remaining) process.kill(target.pid, "SIGTERM");
  const quitAt = Date.now();
  const cleared = await waitUntil(
    async () => {
      const row = await run.ownerWindows("obs");
      return parseOwnerWindows(row?.windows).filter((window) => window.onscreen).length === 0;
    },
    QUIT_BOUND_MS + 2_000,
    100,
  );
  checks.push({
    name: "no_helper_window_after_targets_quit",
    ok: cleared !== null && cleared <= QUIT_BOUND_MS,
    detail: { clearedAfterMs: cleared, boundMs: QUIT_BOUND_MS, sinceQuitMs: Date.now() - quitAt },
  });
}

async function lifecycle(
  run: Run,
  targets: Target[],
  wires: Wire[],
  idleMs: number,
  fadeMs: number,
): Promise<Check[]> {
  const checks: Check[] = [];
  await burst(run, targets, "click", 99);
  if (targets.length >= 2) await checkReleasedSession(run, targets, checks);
  if (targets.length >= 2) await checkQuitTarget(run, targets[1], checks);
  const live = targets.filter((target, index) => index !== 1 || targets.length < 2);
  await checkIdleFade(run, live, { idleMs, fadeMs }, checks);
  await checkTargetsQuit(run, live, checks);
  for (const wire of wires)
    await wire
      .send("release", { session: { ...wire.session } }, { timeoutMs: 3_000 })
      .catch(() => undefined);
  return checks;
}

function hasCursorFor(report: CursorStateReport | undefined, windowId: number): boolean {
  return report?.cursors.some((cursor) => cursor.windowId === windowId) ?? false;
}

function offSpaceDrawCheck(
  reply: JsonObject,
  view: Look,
  before: CursorStateReport | undefined,
  after: CursorStateReport | undefined,
): Check {
  const result = isJsonObject(reply.result) ? reply.result : undefined;
  const performed = result && isJsonObject(result.performed) ? result.performed : undefined;
  const created = createdAfter(after, view.windowId, before?.now ?? null);
  return {
    name: "off_space_act_draws_no_cursor",
    ok: after?.legacy
      ? !(after.cursors[0]?.visible ?? false)
      : created.length === 0 && !hasCursorFor(after, view.windowId),
    detail: {
      reply: {
        ok: reply.ok ?? null,
        offSpace: performed?.offSpace ?? null,
        error: reply.error ?? null,
      },
      created: created.length,
    },
  };
}

async function clickAt(run: Run, target: Target, view: Look, point: Point): Promise<JsonObject> {
  return run.act(target, {
    lookId: view.lookId,
    ...EXTENDED,
    action: "click",
    target: imagePoint(view, point),
    params: {},
  });
}

async function offSpace(run: Run, target: Target): Promise<Check[]> {
  const checks: Check[] = [];
  const view = await run.look(target);
  const point = centre(target.views.customView ?? target.window);
  await clickAt(run, target, view, point);
  await pause(500);
  const hadCursor = hasCursorFor(await run.state(), view.windowId);
  await run.fixtures.trigger(".cu-space-" + target.label, "auto\n");
  const moved = await run.fixtures.waitFor(target.label, (row) => row.event === "spaceMove", 4_000);
  if (moved?.moved !== true || moved.space === -1)
    return [
      {
        name: "off_space",
        ok: null,
        detail: { reason: "no hidden desktop Space to move the fixture to", row: moved ?? null },
      },
    ];
  await pause(400);
  await run.guardFront("after moving a fixture off-Space");
  const gone = await waitUntil(
    async () => !hasCursorFor(await run.state(), view.windowId),
    QUIT_BOUND_MS + 1_000,
  );
  checks.push({
    name: "off_space_old_cursor_removed",
    ok: hadCursor ? gone !== null && gone <= QUIT_BOUND_MS : null,
    detail: { hadCursor, removedAfterMs: gone },
  });
  const before = await run.state();
  const reply = await clickAt(run, target, view, point);
  await pause(600);
  const after = await run.state();
  checks.push(offSpaceDrawCheck(reply, view, before, after));
  await run.guardFront("after the off-Space act");
  return checks;
}

async function startupProblem(options: Options, summaryPath: string): Promise<string | undefined> {
  const failure = await runnerPreflight(options, summaryPath);
  return failure ? preflightProblemText(failure, "the cursor check") : undefined;
}

function frontJson(front: FrontApp | undefined): JsonObject | null {
  return front ? { pid: front.pid ?? null, bundleId: front.bundleId ?? null } : null;
}

function initialSummary(options: Options, frontBefore: FrontApp | undefined): JsonObject {
  return {
    startedAt: new Date().toISOString(),
    helper: { app: options.helperApp, socket: options.helperSocket },
    options: {
      clients: options.clients,
      displays: options.displays,
      reps: options.reps,
      kinds: options.kinds,
      offSpace: options.offSpace,
    },
    frontBefore: frontJson(frontBefore),
  };
}

interface ChosenScreens {
  screens: Screen[];
  chosen: Screen[];
}

async function chooseScreens(
  options: Options,
  fixtures: FixtureSet,
  summary: JsonObject,
): Promise<ChosenScreens> {
  await fixtures.launch({
    label: "screens",
    role: "target",
    env: { CU_FIXTURE_SCREENS_ONLY: "1" },
  });
  const screensRow = await fixtures.waitFor("screens", (row) => row.event === "screens", 5_000);
  const screens = parseScreens(screensRow?.screens);
  summary.screens = screens.map((screen) => ({
    ...screen,
    bounds: rectJson(screen.bounds),
    topLeftFrame: rectJson(screen.topLeftFrame),
  }));
  const unknown = options.displays.filter((id) => !screens.some((screen) => screen.id === id));
  if (unknown.length > 0)
    throw new Error("BLOCKED(unknown display ids: " + unknown.join(",") + ")");
  const chosen = options.displays
    .map((id) => screens.find((screen) => screen.id === id))
    .filter((screen): screen is Screen => screen !== undefined);
  return { screens, chosen };
}

function originEnv(screen: Screen, slot: Point, dx = 0): string {
  return String(screen.bounds.x + slot.x + dx) + "," + String(screen.bounds.y + slot.y);
}

interface PlannedTarget {
  label: string;
  screen: Screen;
  wanted?: Point;
}

async function launchCursorFixtures(
  options: Options,
  fixtures: FixtureSet,
  chosen: Screen[],
): Promise<PlannedTarget[]> {
  const first = chosen[0];
  await fixtures.launch({
    label: "obs",
    role: "target",
    env: { CU_FIXTURE_POINTER_SAMPLER: "1", CU_FIXTURE_ORIGIN: originEnv(first, OBSERVER_SLOT) },
  });
  const placed: PlannedTarget[] = [];
  for (let index = 0; index < options.clients; index++) {
    const screen = chosen[index % chosen.length];
    const slot = SLOTS[Math.floor(index / chosen.length)];
    const label = "t" + index;
    await fixtures.launch({
      label,
      role: "target",
      env: {
        CU_FIXTURE_PARALLEL: "1",
        CU_FIXTURE_INPUT_LOG: "1",
        CU_FIXTURE_ORIGIN: originEnv(screen, slot),
      },
    });
    placed.push({
      label,
      screen,
      wanted: {
        x: screen.bounds.x + slot.x + MAIN_OFFSET.x,
        y: screen.bounds.y + slot.y + MAIN_OFFSET.y,
      },
    });
  }
  if (!options.offSpace) return placed;
  await fixtures.launch({
    label: "off",
    role: "target",
    env: {
      CU_FIXTURE_PARALLEL: "1",
      CU_FIXTURE_ORIGIN: originEnv(first, SLOTS[SLOTS.length - 1], 300),
    },
  });
  return [...placed, { label: "off", screen: first, wanted: undefined }];
}

async function nextLayoutRows(fixtures: FixtureSet, label: string): Promise<JsonObject[]> {
  const before = (await fixtures.rows(label)).filter((row) => row.event === "layout").length;
  await fixtures.trigger(".cu-layout-" + label);
  const until = Date.now() + 2_000;
  let rows = await fixtures.rows(label);
  while (rows.filter((row) => row.event === "layout").length <= before && Date.now() < until) {
    await pause(40);
    rows = await fixtures.rows(label);
  }
  return rows;
}

async function readLayout(fixtures: FixtureSet, label: string): Promise<JsonObject | undefined> {
  let layout: JsonObject | undefined;
  for (let attempt = 0; attempt < 4; attempt++) {
    const rows = await nextLayoutRows(fixtures, label);
    layout = rows.filter((row) => row.event === "layout").at(-1);
    const windows = Array.isArray(layout?.windows) ? layout.windows : [];
    if (windows.every((row) => isJsonObject(row) && row.onActiveSpace === true)) break;
    await pause(300);
  }
  return layout;
}

function mainWindowOf(value: JsonObject | undefined): JsonObject | undefined {
  return (Array.isArray(value?.windows) ? value.windows : []).find(
    (row): row is JsonObject => isJsonObject(row) && row.window === "main",
  );
}

interface PlacedLayout {
  layout: JsonObject | undefined;
  main: JsonObject | undefined;
  frame: Rect | undefined;
  replaced: boolean;
}

interface PlacementRun {
  options: Options;
  fixtures: FixtureSet;
  log: RequestLog;
}

async function placedLayout(
  placement: PlacementRun,
  planned: PlannedTarget,
): Promise<PlacedLayout> {
  const { fixtures, log } = placement;
  const { label, screen, wanted } = planned;
  await fixtures.waitFor(label, (row) => row.event === "layout", 5_000);
  const layout = await readLayout(fixtures, label);
  const main = mainWindowOf(layout);
  const frame = main ? rectOf(main.frame) : undefined;
  if (!wanted || !frame || !main || !isNumber(main.windowNumber) || inside(frame, screen.bounds))
    return { layout, main, frame, replaced: false };
  const fixer = new Wire(placement.options.helperSocket, log);
  await fixer.send("claim", { session: { ...fixer.session } });
  await fixer.send("setWindowFrame", {
    session: { ...fixer.session },
    pid: fixtures.pid(label),
    windowId: main.windowNumber,
    x: wanted.x,
    y: wanted.y,
    width: frame.w,
    height: frame.h,
  });
  await fixer.send("release", { session: { ...fixer.session } });
  await pause(300);
  const replacedLayout = await readLayout(fixtures, label);
  const replacedMain = mainWindowOf(replacedLayout);
  return {
    layout: replacedLayout,
    main: replacedMain,
    frame: replacedMain ? rectOf(replacedMain.frame) : undefined,
    replaced: true,
  };
}

function layoutViews(layout: JsonObject | undefined): Target["views"] {
  const views: Target["views"] = {};
  if (layout && isJsonObject(layout.views))
    for (const [key, value] of Object.entries(layout.views)) {
      const rect = rectOf(value);
      if (rect) views[key] = rect;
    }
  return views;
}

interface CursorTargets {
  targets: Target[];
  offTarget?: Target;
  placement: JsonObject[];
}

async function placeTargets(
  placement: PlacementRun,
  planned: PlannedTarget[],
  wires: Wire[],
): Promise<CursorTargets> {
  const { fixtures, options, log } = placement;
  const found: CursorTargets = { targets: [], placement: [] };
  for (const entry of planned) {
    const { label, screen } = entry;
    const { layout, main, frame, replaced } = await placedLayout(placement, entry);
    const views = layoutViews(layout);
    const usable =
      frame !== undefined && main?.onActiveSpace === true && inside(frame, screen.bounds);
    found.placement.push({
      label,
      display: screen.id,
      frame: frame ? rectJson(frame) : null,
      usable,
      replaced,
    });
    if (!usable || !frame) continue;
    const wire = new Wire(options.helperSocket, log);
    const target: Target = { label, screen, wire, pid: fixtures.pid(label), views, window: frame };
    if (label === "off") found.offTarget = target;
    else {
      found.targets.push(target);
      wires.push(wire);
    }
  }
  return found;
}

async function claimTargets(wires: Wire[], offTarget: Target | undefined): Promise<void> {
  for (const wire of wires) {
    const { reply } = await wire.send("claim", { session: { ...wire.session } });
    if (reply.ok !== true)
      throw new Error("BLOCKED(claim refused: " + JSON.stringify(reply.error ?? null) + ")");
  }
  if (offTarget) {
    await offTarget.wire.send("claim", { session: { ...offTarget.wire.session } });
    wires.push(offTarget.wire);
  }
}

async function runBursts(
  run: Run,
  options: Options,
  targets: Target[],
  all: Check[],
): Promise<JsonObject> {
  const bursts: JsonObject[] = [];
  const latencies: number[] = [];
  const queue: number[] = [];
  const client: number[] = [];
  for (let rep = 0; rep < options.reps; rep++)
    for (const kind of options.kinds) {
      const result = await burst(run, targets, kind, rep);
      all.push(...result.checks);
      latencies.push(...result.latencies);
      queue.push(...result.queueLatencies);
      client.push(...result.clientArrivals);
      bursts.push({
        ...result.detail,
        verdict: verdictOf(result.checks),
        failed: result.checks.filter((check) => check.ok === false).map((check) => ({ ...check })),
      });
    }
  return {
    bursts,
    latency: {
      eventToArrivalMs: stats(latencies),
      eventToDrawnMs: stats(queue),
      clientSendToRestMs: stats(client),
    },
  };
}

async function pointerCheck(run: Run, runFrom: number): Promise<Check> {
  const pointerRows = (await run.fixtures.rows("obs")).filter((row) => row.event === "pointer");
  const pointerSamples = pointerRows.flatMap((row) =>
    isNumber(row.x) && isNumber(row.y) && isNumber(row.ts)
      ? [{ x: row.x, y: row.y, ts: row.ts }]
      : [],
  );
  return scorePointer(pointerSamples, run.actedPoints, { from: runFrom, to: Date.now() });
}

function finalCursors(final: CursorStateReport | undefined): JsonObject | null {
  return final
    ? {
        cursors: final.cursors.length,
        dropped: final.dropped,
        history: final.history.slice(-40).map((event) => ({ ...event })),
      }
    : null;
}

interface CursorRunState {
  summary: JsonObject;
  status: string;
  verdict: string;
  all: Check[];
  wires: Wire[];
}

async function runCursorChecks(
  run: Run,
  options: Options,
  found: CursorTargets,
  state: CursorRunState,
): Promise<void> {
  const { summary, all, wires } = state;
  const { targets, offTarget } = found;
  await claimTargets(wires, offTarget);
  const runFrom = Date.now();
  const measured = await runBursts(run, options, targets, all);
  summary.bursts = measured.bursts;
  summary.latency = measured.latency;
  if (offTarget) all.push(...(await offSpace(run, offTarget)));
  const settings = await run.state();
  all.push(
    ...(await lifecycle(run, targets, wires, settings?.idleMs ?? 8_000, settings?.fadeMs ?? 250)),
  );
  all.push(await pointerCheck(run, runFrom));
  summary.final = finalCursors(await run.state());
  await run.guardFront("at the end");
  state.verdict = verdictOf(all);
}

interface CursorSession {
  options: Options;
  helperAppReal: string;
  log: RequestLog;
  probe: Wire;
  frontBefore: FrontApp | undefined;
  fixtures: FixtureSet;
}

async function runCursors(session: CursorSession, state: CursorRunState): Promise<void> {
  const { options, log, fixtures } = session;
  const { summary } = state;
  const checked = await checkHelper(options.helperSocket, session.helperAppReal, log);
  summary.diagnostics = checked.diagnostics ?? null;
  const helperPid = checked.diagnostics?.pid;
  if (checked.blocked || !isNumber(helperPid))
    throw new Error("BLOCKED(" + (checked.blocked ?? "no helper pid") + ")");
  const { screens, chosen } = await chooseScreens(options, fixtures, summary);
  const run = new Run(session.probe, fixtures, session.frontBefore, helperPid, screens);
  const planned = await launchCursorFixtures(options, fixtures, chosen);
  await pause(700);
  await run.guardFront("after launching the fixtures");
  const found = await placeTargets({ options, fixtures, log }, planned, state.wires);
  summary.placement = found.placement;
  if (found.targets.length < options.clients) {
    state.status =
      "SKIP(only " +
      found.targets.length +
      " of " +
      options.clients +
      " fixture windows are on a showing Space inside their display)";
    state.verdict = "SKIP";
    return;
  }
  await runCursorChecks(run, options, found, state);
}

interface CursorReport {
  verdict: string;
  status: string;
  summaryPath: string;
  latency: JsonValue | undefined;
}

function printCursors(report: CursorReport, all: Check[]): void {
  const failed = all.filter((check) => check.ok === false);
  const latency = isJsonObject(report.latency) ? report.latency : undefined;
  console.log("cursors " + report.verdict + " " + report.status + " (" + report.summaryPath + ")");
  console.log(
    "  checks " +
      all.length +
      ", failed " +
      failed.length +
      (failed.length > 0
        ? ": " +
          failed
            .slice(0, 12)
            .map((check) => check.name)
            .join(", ")
        : ""),
  );
  if (latency) console.log("  latency " + JSON.stringify(latency));
}

async function main(): Promise<number> {
  let options: Options;
  try {
    options = parse(process.argv.slice(2));
  } catch (error) {
    console.error("ARGUMENT " + (error instanceof Error ? error.message : String(error)));
    return 2;
  }
  const summaryPath = join(options.out, "summary.json");
  const problem = await startupProblem(options, summaryPath);
  if (problem) {
    console.error(problem);
    return 2;
  }
  await mkdir(options.out, { recursive: true });
  const helperAppReal = await realpath(options.helperApp);
  const log = new RequestLog(join(options.out, "requests.jsonl"));
  const probe = new Wire(options.helperSocket, log);
  const frontBefore = await frontApp();
  const build = await buildFixture(join(options.out, "fixture-build"));
  const fixtures = new FixtureSet(join(options.out, "fixture"), build);
  await fixtures.prepare();
  const state: CursorRunState = {
    summary: initialSummary(options, frontBefore),
    status: "complete",
    verdict: "FAIL",
    all: [],
    wires: [],
  };
  const { summary, all, wires } = state;
  try {
    await runCursors({ options, helperAppReal, log, probe, frontBefore, fixtures }, state);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    state.status =
      error instanceof FrontChanged || !message.startsWith("BLOCKED")
        ? "ABORTED(" + message + ")"
        : message;
  } finally {
    for (const wire of wires)
      await wire
        .send("release", { session: { ...wire.session } }, { timeoutMs: 3_000 })
        .catch(() => undefined);
    summary.cleanup = await fixtures.quitAll();
    summary.sweptFixturePids = await sweepFixtureProcesses(build);
    await unregisterFixture(build).catch(() => undefined);
    summary.frontAfter = frontJson(await frontApp());
    await log.flush();
  }
  const { status } = state;
  summary.status = status;
  const verdict = status === "complete" || state.verdict === "SKIP" ? state.verdict : "BLOCKED";
  summary.verdict = verdict;
  summary.checks = all.map((check) => ({ ...check }));
  summary.failed = all.filter((check) => check.ok === false).map((check) => check.name);
  summary.finishedAt = new Date().toISOString();
  await writeFile(summaryPath, JSON.stringify(summary, null, 2) + "\n");
  printCursors({ verdict, status, summaryPath, latency: summary.latency }, all);
  return verdict === "PASS" || verdict === "SKIP" ? 0 : 1;
}

process.exit(await main());
