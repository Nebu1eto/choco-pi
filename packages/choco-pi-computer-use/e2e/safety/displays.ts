import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  isJsonObject,
  isNumber,
  isString,
  jsonText,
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
  parseCursorState,
  parseOwnerWindows,
  parseScreens,
  pointOf,
  rectJson,
  rectOf,
  sameRect,
  scoreCursorState,
  scoreOverlayBounds,
  type Check,
  type CursorState,
  type Point,
  type Rect,
  type Screen,
} from "./displays-score.ts";
import { FixtureSet, frontApp, sweepFixtureProcesses, type FrontApp } from "./fixtures.ts";
import { checkHelper } from "./scenarios.ts";
import { RequestLog, Wire, WireError } from "./wire.ts";

interface Options {
  helperApp: string;
  helperSocket: string;
  out: string;
  displays?: number[];
  minDisplays: number;
  overlayOnly: boolean;
}

class ArgumentError extends Error {}

class FrontChanged extends Error {}

class ListOnly extends Error {}

const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const MAIN_TITLE = "CU Fixture Target";
const APPKIT_TITLE = "CU Matrix AppKit";
const EXTENDED = { policy: "background", backgroundDelivery: "extended" };
const STANDARD = { policy: "background" };
const TYPED = "display-probe";

function parse(argv: string[]): Options {
  const value = (flag: string): string | undefined => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const helperApp = value("--helper-app");
  const helperSocket = value("--helper-socket");
  const out = value("--out");
  if (!helperApp || !helperSocket || !out)
    throw new ArgumentError(
      "usage: displays.ts --helper-app <app> --helper-socket <socket> --out <dir> [--displays <id,id>] [--min-displays <n>] [--overlay-only]",
    );
  const listed = value("--displays");
  const displays = listed?.split(",").map((id) => Number(id.trim()));
  if (displays?.some((id) => !Number.isSafeInteger(id)))
    throw new ArgumentError("--displays takes comma-separated display ids");
  const minDisplays = Number(value("--min-displays") ?? "2");
  if (!Number.isSafeInteger(minDisplays) || minDisplays < 1)
    throw new ArgumentError("--min-displays takes a positive integer");
  return {
    helperApp: resolve(helperApp),
    helperSocket: resolve(helperSocket),
    out: resolve(out),
    displays,
    minDisplays,
    overlayOnly: argv.includes("--overlay-only"),
  };
}

interface Look {
  lookId: string;
  outline: JsonObject;
  frame: Rect;
  scaleFactor: number;
  imageWidth: number;
  imageHeight: number;
}

function findNode(node: JsonObject, identifier: string): JsonObject | undefined {
  if (node.identifier === identifier) return node;
  const children = Array.isArray(node.children) ? node.children : [];
  for (const child of children) {
    if (!isJsonObject(child)) continue;
    const found = findNode(child, identifier);
    if (found) return found;
  }
  return undefined;
}

function globalRect(view: Look, rect: Rect): Rect {
  const scale = view.frame.w / view.imageWidth;
  return {
    x: view.frame.x + rect.x * scale,
    y: view.frame.y + rect.y * scale,
    w: rect.w * scale,
    h: rect.h * scale,
  };
}

function pointJson(point: Point): JsonObject {
  return { x: point.x, y: point.y };
}

function imagePoint(view: Look, point: Point): Point {
  return {
    x: ((point.x - view.frame.x) / view.frame.w) * view.imageWidth,
    y: ((point.y - view.frame.y) / view.frame.h) * view.imageHeight,
  };
}

interface Layout {
  windows: { window: string; frame: Rect; onActiveSpace: boolean; screen: number }[];
  views: Record<string, Rect>;
}

function parseLayout(row: JsonObject): Layout {
  const windows: Layout["windows"] = [];
  for (const entry of Array.isArray(row.windows) ? row.windows : []) {
    if (!isJsonObject(entry) || !isString(entry.window)) continue;
    const frame = rectOf(entry.frame);
    if (!frame) continue;
    windows.push({
      window: entry.window,
      frame,
      onActiveSpace: entry.onActiveSpace === true,
      screen: isNumber(entry.screen) ? entry.screen : 0,
    });
  }
  const views: Record<string, Rect> = {};
  if (isJsonObject(row.views))
    for (const [name, value] of Object.entries(row.views)) {
      const rect = rectOf(value);
      if (rect) views[name] = rect;
    }
  return { windows, views };
}

function parseDisplayLook(reply: JsonObject, title: string): Look {
  const look = decodeSuccessfulLook(reply);
  if (look?.scaleFactor === undefined)
    throw new Error(`look ${title}: ${JSON.stringify(reply.error ?? "invalid reply")}`);
  return {
    lookId: look.lookId,
    outline: look.outline,
    frame: look.frame,
    scaleFactor: look.scaleFactor,
    imageWidth: look.imageWidth,
    imageHeight: look.imageHeight,
  };
}

class Run {
  readonly wire: Wire;
  readonly fixtures: FixtureSet;
  readonly frontBefore: FrontApp | undefined;
  readonly helperPid: number;
  readonly screens: Screen[];
  cursorStateSupported: boolean | null = null;
  private ownerSeq = 0;

  constructor(
    wire: Wire,
    fixtures: FixtureSet,
    frontBefore: FrontApp | undefined,
    helperPid: number,
    screens: Screen[],
  ) {
    this.wire = wire;
    this.fixtures = fixtures;
    this.frontBefore = frontBefore;
    this.helperPid = helperPid;
    this.screens = screens;
  }

  async guardFront(when: string): Promise<void> {
    const front = await frontApp();
    if (front?.pid !== this.frontBefore?.pid)
      throw new FrontChanged(
        `frontmost app changed ${when}: pid ${String(this.frontBefore?.pid)} -> ${String(front?.pid)} (${front?.bundleId ?? "unknown"})`,
      );
  }

  async layout(label: string): Promise<Layout | undefined> {
    const rows = await this.fixtures.rows(label);
    const row = rows.filter((entry) => entry.event === "layout").at(-1);
    return row ? parseLayout(row) : undefined;
  }

  async look(pid: number, title: string): Promise<Look> {
    const listed = await this.wire.send("listWindows", { pid });
    const windows = Array.isArray(listed.reply.result) ? listed.reply.result : [];
    const window = windows.find((entry) => isJsonObject(entry) && entry.title === title);
    if (!isJsonObject(window)) throw new Error(`window not found: ${title}`);
    const args: JsonObject = { includeImage: true, readText: "never" };
    if (isNumber(window.windowId)) args.windowId = window.windowId;
    if (isString(window.windowRef)) args.windowRef = window.windowRef;
    const { reply } = await this.wire.send("look", args);
    return parseDisplayLook(reply, title);
  }

  async act(fields: JsonObject): Promise<JsonObject> {
    try {
      const { reply } = await this.wire.send(
        "act",
        { ...this.wire.actEnvelope(), ...fields },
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
    await this.fixtures.trigger(`.cu-owner-windows-${label}`, `${this.helperPid} ${seq}\n`);
    return this.fixtures.waitFor(
      label,
      (row) => row.event === "ownerWindows" && row.seq === seq,
      3_000,
    );
  }

  async cursorChecks(label: string, expected: Screen, acted: Point): Promise<Check[]> {
    let state: CursorState | undefined;
    if (this.cursorStateSupported !== false) {
      const until = Date.now() + 6_000;
      for (;;) {
        const { reply } = await this.wire.send("agentCursorState", {});
        const code = isJsonObject(reply.error) ? reply.error.code : undefined;
        if (code === "unknown_command") {
          this.cursorStateSupported = false;
          break;
        }
        this.cursorStateSupported = true;
        const current = parseCursorState(reply.result);
        const settled =
          current?.animating === false &&
          current.target !== undefined &&
          distance(current.target, acted) <= 0.5;
        if (settled || Date.now() >= until) break;
        await pause(150);
      }
      if (this.cursorStateSupported) {
        await pause(150);
        const { reply } = await this.wire.send("agentCursorState", { capture: true });
        state = parseCursorState(reply.result);
      }
    }
    if (!this.cursorStateSupported) await pause(2_000);
    const checks = scoreCursorState(state, expected, acted);
    const row = await this.ownerWindows(label);
    checks.unshift(
      row
        ? scoreOverlayBounds(parseOwnerWindows(row.windows), expected, this.screens, acted)
        : { name: "overlay_window_bounds", ok: null, detail: { reason: "fixture did not report" } },
    );
    return checks;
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
      extendedDelivery:
        result && isJsonObject(result.performed)
          ? (result.performed.extendedDelivery ?? null)
          : null,
      transportError: reply.transportError ?? null,
    },
  };
}

function pointCheck(name: string, row: JsonObject | undefined, expected: Point): Check {
  const at = row ? pointOf(row.at) : undefined;
  return {
    name,
    ok: at !== undefined && distance(at, expected) <= 2,
    detail: { at: at ? { ...at } : null, expected: { ...expected }, row: row ?? null },
  };
}

interface DisplayCheck {
  run: Run;
  screen: Screen;
  label: string;
  pid: number;
  views: Record<string, Rect>;
  checks: Check[];
}

function elementCheck(
  screen: Screen,
  name: string,
  view: Look,
  identifier: string,
  fixture?: Rect,
): Check {
  const node = findNode(view.outline, identifier);
  const rect = node ? rectOf(node.rect) : undefined;
  const global = rect ? globalRect(view, rect) : undefined;
  return {
    name,
    ok:
      global !== undefined &&
      fixture !== undefined &&
      sameRect(global, fixture, 2) &&
      inside(global, screen.bounds),
    detail: {
      look: global ? rectJson(global) : null,
      fixture: fixture ? rectJson(fixture) : null,
    },
  };
}

function frameChecks(display: DisplayCheck, main: Look, fixtureMain: Rect | undefined): void {
  const { screen, checks } = display;
  checks.push({
    name: "look_frame_on_display",
    ok: inside(main.frame, screen.bounds),
    detail: { frame: rectJson(main.frame), display: rectJson(screen.bounds) },
  });
  checks.push({
    name: "look_frame_matches_fixture",
    ok: fixtureMain !== undefined && sameRect(main.frame, fixtureMain, 2),
    detail: {
      look: rectJson(main.frame),
      fixture: fixtureMain ? rectJson(fixtureMain) : null,
    },
  });
  const expectedWidth = Math.round(main.frame.w * screen.backingScale);
  checks.push({
    name: "screenshot_scale",
    ok:
      Math.abs(main.scaleFactor - screen.backingScale) <= 0.01 &&
      Math.abs(main.imageWidth - expectedWidth) <= 1,
    detail: {
      scaleFactor: main.scaleFactor,
      backingScale: screen.backingScale,
      imageWidth: main.imageWidth,
      imageHeight: main.imageHeight,
      expectedWidth,
    },
  });
}

async function pushCursorChecks(
  display: DisplayCheck,
  prefix: string,
  acted: Point,
): Promise<void> {
  const { run, screen, label, checks } = display;
  for (const check of await run.cursorChecks(label, screen, acted))
    checks.push({ ...check, name: `${prefix}_${check.name}` });
}

async function checkClickXy(display: DisplayCheck, main: Look): Promise<void> {
  const { run, label, pid, checks } = display;
  const custom = display.views.customView;
  if (!custom) return;
  const acted = centre(custom);
  const since = Date.now();
  const reply = await run.act({
    pid,
    lookId: main.lookId,
    ...EXTENDED,
    action: "click",
    target: pointJson(imagePoint(main, acted)),
    params: {},
  });
  checks.push(replyCheck("click_xy_reply", reply));
  const hit = await run.rowAfter(label, since, (row) => row.event === "customHit");
  checks.push(pointCheck("click_xy_effect", hit, acted));
  await run.guardFront("after click_xy");
  await pushCursorChecks(display, "click_xy", acted);
}

async function checkAxPress(display: DisplayCheck, main: Look): Promise<void> {
  const { run, label, pid, checks } = display;
  const increment = findNode(main.outline, "cu-increment");
  if (!increment || !isString(increment.ref)) return;
  const since = Date.now();
  const reply = await run.act({
    pid,
    lookId: main.lookId,
    ...STANDARD,
    action: "press",
    target: { ref: increment.ref },
    params: {},
  });
  checks.push(replyCheck("ax_press_reply", reply));
  const row = await run.rowAfter(label, since, (entry) => entry.event === "increment");
  checks.push({ name: "ax_press_effect", ok: row !== undefined, detail: { row: row ?? null } });
  await run.guardFront("after AX press");
}

async function checkTypeText(display: DisplayCheck, main: Look): Promise<void> {
  const { run, label, pid, checks } = display;
  const field = findNode(main.outline, "cu-field");
  if (!field || !isString(field.ref)) return;
  const since = Date.now();
  const reply = await run.act({
    pid,
    lookId: main.lookId,
    ...STANDARD,
    action: "typeText",
    target: { ref: field.ref },
    params: { text: TYPED },
  });
  checks.push(replyCheck("type_text_reply", reply));
  const row = await run.rowAfter(
    label,
    since,
    (entry) => entry.event === "fieldValue" && entry.length === TYPED.length,
    5_000,
  );
  checks.push({
    name: "type_text_effect",
    ok: row !== undefined,
    detail: { row: row ?? null, valueMatches: row?.value === TYPED },
  });
  await run.guardFront("after typing");
}

async function lookAppKitWindow(display: DisplayCheck): Promise<Look> {
  const { run, label, pid, screen, views, checks } = display;
  const since = Date.now();
  await run.fixtures.trigger(`.cu-front-${label}`, "appkit\n");
  await run.rowAfter(label, since, (row) => row.event === "orderedFront");
  await pause(200);
  await run.guardFront("after ordering the AppKit window front");
  const appkit = await run.look(pid, APPKIT_TITLE);
  checks.push(
    elementCheck(screen, "element_frame_scroll_view", appkit, "cu-scroll", views.scrollView),
  );
  checks.push(elementCheck(screen, "element_frame_drag_view", appkit, "cu-drag", views.dragView));
  return appkit;
}

async function checkScrollXy(display: DisplayCheck, appkit: Look): Promise<void> {
  const { run, label, pid, checks } = display;
  const scroll = display.views.scrollView;
  if (!scroll) return;
  const acted = centre(scroll);
  const since = Date.now();
  const reply = await run.act({
    pid,
    lookId: appkit.lookId,
    ...EXTENDED,
    action: "scroll",
    target: pointJson(imagePoint(appkit, acted)),
    params: { scrollX: 0, scrollY: 200 },
  });
  checks.push(replyCheck("scroll_xy_reply", reply));
  const moved = await run.rowAfter(
    label,
    since,
    (row) => row.event === "scrollPosition" && row.y !== 500,
  );
  checks.push({
    name: "scroll_xy_effect",
    ok: moved !== undefined,
    detail: { row: moved ?? null },
  });
  const wheel = await run.rowAfter(label, since, (row) => row.event === "targetScrollWheel", 500);
  checks.push(pointCheck("scroll_xy_location", wheel, acted));
  await run.guardFront("after scroll_xy");
  await pushCursorChecks(display, "scroll_xy", acted);
}

async function checkDrag(display: DisplayCheck, appkit: Look): Promise<void> {
  const { run, label, pid, checks } = display;
  const drag = display.views.dragView;
  if (!drag) return;
  const y = drag.y + drag.h / 2;
  const from = { x: drag.x + drag.w * 0.15, y };
  const to = { x: drag.x + drag.w * 0.85, y };
  const path = [0, 1 / 3, 2 / 3, 1].map((step) =>
    pointJson(imagePoint(appkit, { x: from.x + (to.x - from.x) * step, y })),
  );
  const since = Date.now();
  const reply = await run.act({
    pid,
    lookId: appkit.lookId,
    ...EXTENDED,
    action: "drag",
    target: pointJson(imagePoint(appkit, from)),
    params: { path },
  });
  checks.push(replyCheck("drag_reply", reply));
  const up = await run.rowAfter(label, since, (row) => row.event === "dragUp");
  const down = await run.rowAfter(label, since, (row) => row.event === "dragDown", 500);
  checks.push({
    name: "drag_effect",
    ok: up?.startRegion === "A" && up.endRegion === "B",
    detail: { row: up ?? null },
  });
  checks.push(pointCheck("drag_start_location", down, from));
  checks.push(pointCheck("drag_end_location", up, to));
  await run.guardFront("after drag");
  await pushCursorChecks(display, "drag", to);
}

async function checkDisplay(
  run: Run,
  screen: Screen,
  label: string,
  overlayOnly: boolean,
): Promise<Check[]> {
  const pid = run.fixtures.pid(label);
  const layout = await run.layout(label);
  const views = layout?.views ?? {};
  const fixtureMain = layout?.windows.find((window) => window.window === "main");
  const display: DisplayCheck = { run, screen, label, pid, views, checks: [] };
  const { checks } = display;
  const main = await run.look(pid, MAIN_TITLE);
  frameChecks(display, main, fixtureMain?.frame);
  checks.push(
    elementCheck(screen, "element_frame_custom_view", main, "cu-custom-view", views.customView),
  );
  checks.push(elementCheck(screen, "element_frame_field", main, "cu-field", views.field));
  await checkClickXy(display, main);
  if (overlayOnly) return checks;
  await checkAxPress(display, main);
  await checkTypeText(display, main);
  const appkit = await lookAppKitWindow(display);
  await checkScrollXy(display, appkit);
  await checkDrag(display, appkit);
  return checks;
}

async function checkFollow(
  run: Run,
  displays: { screen: Screen; label: string }[],
): Promise<Check[]> {
  const checks: Check[] = [];
  const order = [...displays, displays[0]];
  for (const [index, { screen, label }] of order.entries()) {
    const pid = run.fixtures.pid(label);
    const layout = await run.layout(label);
    const custom = layout?.views.customView;
    if (!custom) {
      checks.push({ name: `follow_${index}`, ok: null, detail: { reason: "no custom view" } });
      continue;
    }
    const view = await run.look(pid, MAIN_TITLE);
    const acted = centre(custom);
    const reply = await run.act({
      pid,
      lookId: view.lookId,
      ...EXTENDED,
      action: "click",
      target: pointJson(imagePoint(view, acted)),
      params: {},
    });
    checks.push(replyCheck(`follow_${index}_d${screen.id}_reply`, reply));
    await run.guardFront("during the follow check");
    for (const check of await run.cursorChecks(label, screen, acted))
      checks.push({ ...check, name: `follow_${index}_d${screen.id}_${check.name}` });
  }
  return checks;
}

async function replaceWindows(
  log: RequestLog,
  fixtures: FixtureSet,
  label: string,
  screen: Screen,
  reference: Map<string, Rect>,
  socket: string,
): Promise<void> {
  const rows = await fixtures.rows(label);
  const last = rows.filter((row) => row.event === "layout").at(-1);
  const fixer = new Wire(socket, log);
  await fixer.send("claim", { session: { ...fixer.session } });
  for (const entry of Array.isArray(last?.windows) ? last.windows : []) {
    if (!isJsonObject(entry) || !isString(entry.window) || !isNumber(entry.windowNumber)) continue;
    const offset = reference.get(entry.window);
    if (!offset) continue;
    await fixer.send("setWindowFrame", {
      session: { ...fixer.session },
      pid: fixtures.pid(label),
      windowId: entry.windowNumber,
      x: screen.bounds.x + offset.x,
      y: screen.bounds.y + offset.y,
      width: offset.w,
      height: offset.h,
    });
  }
  await fixer.send("release", { session: { ...fixer.session } });
  await pause(300);
  const before = rows.filter((row) => row.event === "layout").length;
  await fixtures.trigger(`.cu-layout-${label}`);
  const until = Date.now() + 2_000;
  while (
    (await fixtures.rows(label)).filter((row) => row.event === "layout").length <= before &&
    Date.now() < until
  )
    await pause(40);
}

function verdictOf(checks: Check[]): "PASS" | "FAIL" {
  return checks.some((check) => check.ok === false) ? "FAIL" : "PASS";
}

interface Placement {
  screen: Screen;
  label: string;
}

interface DisplayRunState {
  summary: JsonObject;
  status: string;
  verdict: string;
  displayResults: JsonObject[];
  claimed: boolean;
}

interface ScreenDiscovery {
  screens: Screen[];
  conversion: Check;
}

async function startupProblem(options: Options, summaryPath: string): Promise<string | undefined> {
  const failure = await runnerPreflight(options, summaryPath);
  return failure ? preflightProblemText(failure, "the display check") : undefined;
}

function frontJson(front: FrontApp | undefined): JsonObject | null {
  return front ? { pid: front.pid ?? null, bundleId: front.bundleId ?? null } : null;
}

async function discoverScreens(
  fixtures: FixtureSet,
  summary: JsonObject,
): Promise<ScreenDiscovery> {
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
  const key = screens.find((screen) => screen.main);
  summary.keyDisplay = key?.id ?? null;
  const conversion: Check = {
    name: "screen_bounds_match_cocoa_frames",
    ok:
      screens.length > 0 &&
      screens.every((screen) => sameRect(screen.bounds, screen.topLeftFrame, 0.5)),
    detail: { screens: screens.length },
  };
  return { screens, conversion };
}

function chosenScreens(options: Options, screens: Screen[]): Screen[] {
  const chosen = options.displays;
  if (!chosen) throw new ListOnly();
  const candidates = screens.filter((screen) => chosen.includes(screen.id));
  const unknown = chosen.filter((id) => !screens.some((screen) => screen.id === id));
  if (unknown.length > 0) throw new Error(`BLOCKED(unknown display ids: ${unknown.join(",")})`);
  return candidates;
}

async function launchDisplayFixtures(
  fixtures: FixtureSet,
  candidates: Screen[],
): Promise<Placement[]> {
  const placed: Placement[] = [];
  for (const screen of candidates) {
    const label = `d${screen.id}`;
    await fixtures.launch({
      label,
      role: "target",
      env: { CU_FIXTURE_MATRIX: "1", CU_FIXTURE_ORIGIN: `${screen.bounds.x},${screen.bounds.y}` },
    });
    placed.push({ screen, label });
  }
  return placed;
}

interface PlacementContext {
  run: Run;
  log: RequestLog;
  socket: string;
  reference?: Map<string, Rect>;
}

function relativeLayout(layout: Layout, screen: Screen): Map<string, Rect> {
  return new Map(
    layout.windows.map((window) => [
      window.window,
      {
        ...window.frame,
        x: window.frame.x - screen.bounds.x,
        y: window.frame.y - screen.bounds.y,
      },
    ]),
  );
}

async function settledLayout(
  context: PlacementContext,
  placement: Placement,
): Promise<Layout | undefined> {
  const { run } = context;
  const { screen, label } = placement;
  const layout = await run.fixtures
    .waitFor(label, (row) => row.event === "layout", 5_000)
    .then(() => run.layout(label));
  const outside = (layout?.windows ?? []).some((window) => !inside(window.frame, screen.bounds));
  if (!outside && layout && layout.windows.length > 0 && !context.reference)
    context.reference = relativeLayout(layout, screen);
  if (!outside || !context.reference) return layout;
  await replaceWindows(context.log, run.fixtures, label, screen, context.reference, context.socket);
  return run.layout(label);
}

function placementProblems(layout: Layout | undefined, screen: Screen): string[] {
  const windows = layout?.windows ?? [];
  const reasons: string[] = [];
  if (windows.length === 0) reasons.push("no layout reported");
  for (const window of windows) {
    if (!window.onActiveSpace) reasons.push(`${window.window} not on the active Space`);
    if (!inside(window.frame, screen.bounds))
      reasons.push(`${window.window} not inside the display`);
  }
  return reasons;
}

async function usablePlacements(
  context: PlacementContext,
  placed: Placement[],
  state: DisplayRunState,
): Promise<Placement[]> {
  const usable: Placement[] = [];
  for (const placement of placed) {
    const { screen, label } = placement;
    const reasons = placementProblems(await settledLayout(context, placement), screen);
    state.displayResults.push({
      id: screen.id,
      name: screen.name,
      label,
      usable: reasons.length === 0,
      reasons,
    });
    if (reasons.length === 0) usable.push(placement);
  }
  return usable;
}

async function runDisplayChecks(
  run: Run,
  options: Options,
  usable: Placement[],
  discovery: ScreenDiscovery,
  state: DisplayRunState,
): Promise<void> {
  const { wire } = run;
  const { summary } = state;
  const { reply } = await wire.send("claim", { session: { ...wire.session } });
  if (reply.ok !== true)
    throw new Error(`BLOCKED(claim refused: ${JSON.stringify(reply.error ?? null)})`);
  state.claimed = true;
  const all: Check[] = [discovery.conversion];
  for (const { screen, label } of usable) {
    const checks = await checkDisplay(run, screen, label, options.overlayOnly);
    const entry = state.displayResults.find((result) => result.id === screen.id);
    if (entry) {
      entry.verdict = verdictOf(checks);
      entry.checks = checks.map((check) => ({ ...check }));
    }
    all.push(...checks);
  }
  const follow = usable.length >= 2 && !options.overlayOnly ? await checkFollow(run, usable) : [];
  summary.follow = follow.map((check) => ({ ...check }));
  all.push(...follow);
  summary.agentCursorState = run.cursorStateSupported;
  summary.conversion = { ...discovery.conversion };
  state.verdict = verdictOf(all);
}

interface DisplaySession {
  options: Options;
  helperAppReal: string;
  log: RequestLog;
  wire: Wire;
  frontBefore: FrontApp | undefined;
  fixtures: FixtureSet;
}

async function runDisplays(session: DisplaySession, state: DisplayRunState): Promise<void> {
  const { options, log, wire, fixtures } = session;
  const { summary } = state;
  const checked = await checkHelper(options.helperSocket, session.helperAppReal, log);
  summary.diagnostics = checked.diagnostics ?? null;
  const helperPid = checked.diagnostics?.pid;
  if (checked.blocked || !isNumber(helperPid))
    throw new Error(`BLOCKED(${checked.blocked ?? "no helper pid"})`);
  const discovery = await discoverScreens(fixtures, summary);
  const candidates = chosenScreens(options, discovery.screens);
  const run = new Run(wire, fixtures, session.frontBefore, helperPid, discovery.screens);
  const placed = await launchDisplayFixtures(fixtures, candidates);
  await pause(700);
  await run.guardFront("after launching the fixtures");
  const usable = await usablePlacements({ run, log, socket: options.helperSocket }, placed, state);
  if (usable.length < options.minDisplays) {
    state.status = `SKIP(fewer than ${options.minDisplays} of the chosen displays show a desktop Space: ${usable.length} usable of ${candidates.length})`;
    state.verdict = "SKIP";
    return;
  }
  await runDisplayChecks(run, options, usable, discovery, state);
}

function summaryVerdict(status: string, verdict: string): string {
  if (status.startsWith("LIST")) return "LIST";
  return status === "complete" || verdict === "SKIP" ? verdict : "BLOCKED";
}

interface DisplayReport {
  status: string;
  verdict: string;
  screens: JsonValue | undefined;
  summaryPath: string;
}

function printDisplays(report: DisplayReport, displayResults: JsonObject[]): void {
  const { status, verdict, summaryPath } = report;
  for (const entry of displayResults)
    console.log(
      `display ${jsonText(entry.id)} ${jsonText(entry.name)}: ${jsonText(entry.verdict ?? (entry.usable ? "not run" : "unusable"))}`,
    );
  console.log(`displays ${verdict} ${status} (${summaryPath})`);
  if (verdict !== "LIST") return;
  for (const screen of parseScreens(report.screens))
    console.log(
      `  display ${screen.id} ${screen.name}: bounds ${screen.bounds.x},${screen.bounds.y} ${screen.bounds.w}x${screen.bounds.h} scale ${screen.backingScale}${screen.primary ? " primary" : ""}`,
    );
}

async function main(): Promise<number> {
  let options: Options;
  try {
    options = parse(process.argv.slice(2));
  } catch (error) {
    console.error(`ARGUMENT ${error instanceof Error ? error.message : String(error)}`);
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
  const wire = new Wire(options.helperSocket, log);
  const frontBefore = await frontApp();
  const build = await buildFixture(join(options.out, "fixture-build"));
  const fixtures = new FixtureSet(join(options.out, "fixture"), build);
  await fixtures.prepare();
  const summary: JsonObject = {
    startedAt: new Date().toISOString(),
    helper: { app: options.helperApp, socket: options.helperSocket },
    fixture: { hash: build.hash, dir: build.dir, logs: fixtures.dir },
    frontBefore: frontJson(frontBefore),
  };
  const state: DisplayRunState = {
    summary,
    status: "complete",
    verdict: "FAIL",
    displayResults: [],
    claimed: false,
  };
  try {
    await runDisplays({ options, helperAppReal, log, wire, frontBefore, fixtures }, state);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof ListOnly)
      state.status = "LIST(pass --displays <id,id> to choose the displays to test)";
    else if (error instanceof FrontChanged || !message.startsWith("BLOCKED"))
      state.status = `ABORTED(${message})`;
    else state.status = message;
  } finally {
    if (state.claimed)
      await wire
        .send("release", { session: { ...wire.session } }, { timeoutMs: 3_000 })
        .catch(() => undefined);
    summary.cleanup = await fixtures.quitAll();
    summary.sweptFixturePids = await sweepFixtureProcesses(build);
    await unregisterFixture(build).catch(() => undefined);
    summary.frontAfter = frontJson(await frontApp());
    await log.flush();
  }
  summary.status = state.status;
  const verdict = summaryVerdict(state.status, state.verdict);
  summary.verdict = verdict;
  summary.displays = state.displayResults;
  summary.finishedAt = new Date().toISOString();
  await writeFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`);
  printDisplays(
    { status: state.status, verdict, screens: summary.screens, summaryPath },
    state.displayResults,
  );
  return verdict === "PASS" || verdict === "SKIP" ? 0 : 1;
}

process.exit(await main());
