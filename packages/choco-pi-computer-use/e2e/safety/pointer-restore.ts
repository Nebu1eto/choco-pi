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
import { compactPreflightProblemText, runnerPreflight } from "./runner-checks.ts";
import { parseCursorReport } from "./cursors-score.ts";
import { distance, rectOf, type Check, type Point, type Rect } from "./displays-score.ts";
import { FixtureSet, frontApp, sweepFixtureProcesses, type FrontApp } from "./fixtures.ts";
import { checkHelper } from "./scenarios.ts";
import { RequestLog, Wire } from "./wire.ts";

interface Options {
  helperApp: string;
  helperSocket: string;
  out: string;
}

const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const HOLDER_TITLE = "CU Focus Holder";
const GRANT = { policy: "foreground", foregroundGrant: true };

function parse(argv: string[]): Options {
  const value = (flag: string): string | undefined => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const helperApp = value("--helper-app");
  const helperSocket = value("--helper-socket");
  const out = value("--out");
  if (!helperApp || !helperSocket || !out)
    throw new Error(
      "usage: pointer-restore.ts --helper-app <app> --helper-socket <socket> --out <dir>",
    );
  return { helperApp: resolve(helperApp), helperSocket: resolve(helperSocket), out: resolve(out) };
}

interface PointerSample extends Point {
  ts: number;
}

interface HolderView {
  lookId: string;
  frame: Rect;
  width: number;
  height: number;
}

interface ViewPoint {
  global: Point;
  image: JsonObject;
}

interface ActPlan {
  fields: JsonObject;
  acted: Point;
}

type CursorEntry = NonNullable<ReturnType<typeof parseCursorReport>>["cursors"][number];

interface ActOutcome {
  start: PointerSample | undefined;
  end: PointerSample | undefined;
  reachedActed: boolean;
  restore: JsonValue;
  cursor: CursorEntry | undefined;
}

interface PointerRun {
  wire: Wire;
  fixtures: FixtureSet;
  checks: Check[];
  acts: JsonObject[];
  claimed: boolean;
}

interface HolderTarget {
  holderPid: number;
  windowId: number;
}

const GESTURE_OFFSET = { x: 0.8, y: 0.8 };

async function pointerSamples(fixtures: FixtureSet): Promise<PointerSample[]> {
  return (await fixtures.rows("holder")).flatMap((row) =>
    row.event === "pointer" && isNumber(row.x) && isNumber(row.y) && isNumber(row.ts)
      ? [{ x: row.x, y: row.y, ts: row.ts }]
      : [],
  );
}

function pointAt(view: HolderView, fx: number, fy: number): ViewPoint {
  return {
    global: { x: view.frame.x + view.frame.w * fx, y: view.frame.y + view.frame.h * fy },
    image: { x: view.width * fx, y: view.height * fy },
  };
}

function plainPoint(sample: PointerSample | undefined): JsonObject | null {
  return sample ? { x: sample.x, y: sample.y } : null;
}

async function setUpHolder(
  run: PointerRun,
  options: Options,
  log: RequestLog,
): Promise<HolderTarget> {
  const { wire, fixtures } = run;
  const checked = await checkHelper(options.helperSocket, await realpath(options.helperApp), log);
  if (checked.blocked) throw new Error("BLOCKED(" + checked.blocked + ")");
  await fixtures.launch({
    label: "holder",
    role: "holder",
    env: { CU_FIXTURE_POINTER_SAMPLER: "1" },
  });
  await pause(600);
  const holderPid = fixtures.pid("holder");
  const front = await frontApp();
  if (front?.pid !== holderPid) throw new Error("BLOCKED(the holder did not become frontmost)");
  const { reply: claim } = await wire.send("claim", { session: { ...wire.session } });
  if (claim.ok !== true) throw new Error("BLOCKED(claim refused)");
  run.claimed = true;
  const listed = await wire.send("listWindows", { pid: holderPid });
  const windows = Array.isArray(listed.reply.result) ? listed.reply.result : [];
  const window = windows.find((entry) => isJsonObject(entry) && entry.title === HOLDER_TITLE);
  if (!isJsonObject(window) || !isNumber(window.windowId))
    throw new Error("BLOCKED(holder window not found)");
  return { holderPid, windowId: window.windowId };
}

async function lookHolder(run: PointerRun, target: HolderTarget): Promise<HolderView> {
  const { reply } = await run.wire.send("look", {
    windowId: target.windowId,
    includeImage: true,
    readText: "never",
  });
  const result = isJsonObject(reply.result) ? reply.result : undefined;
  const win = result && isJsonObject(result.window) ? result.window : undefined;
  const image = result && isJsonObject(result.image) ? result.image : undefined;
  const frame = win ? rectOf(win.framePoints) : undefined;
  if (
    !result ||
    !isString(result.lookId) ||
    !frame ||
    !image ||
    !isNumber(image.width) ||
    !isNumber(image.height)
  )
    throw new Error("BLOCKED(holder look failed)");
  return { lookId: result.lookId, frame, width: image.width, height: image.height };
}

function pointerRestoreOf(reply: JsonObject): JsonValue {
  const result = isJsonObject(reply.result) ? reply.result : undefined;
  const performed = result && isJsonObject(result.performed) ? result.performed : undefined;
  const errorDetails =
    isJsonObject(reply.error) && isJsonObject(reply.error.details)
      ? reply.error.details
      : undefined;
  return performed?.pointerRestore ?? errorDetails?.pointerRestore ?? null;
}

interface ActRecordInput extends ActOutcome {
  name: string;
  reply: JsonObject;
  acted: Point;
  changesDuring: number;
}

function actRecord(input: ActRecordInput): JsonObject {
  const { reply, cursor } = input;
  const result = isJsonObject(reply.result) ? reply.result : undefined;
  return {
    name: input.name,
    ok: reply.ok ?? null,
    outcome: result && isString(result.outcome) ? result.outcome : null,
    error: reply.error ?? null,
    start: plainPoint(input.start),
    end: plainPoint(input.end),
    acted: { ...input.acted },
    pointerReachedActed: input.reachedActed,
    pointerRestore: input.restore,
    changesDuring: input.changesDuring,
    cursor: cursor
      ? {
          delivery: cursor.target ? "drawn" : "none",
          target: cursor.target ? { ...cursor.target } : null,
        }
      : null,
  };
}

async function armWarp(fixtures: FixtureSet, warp: Point): Promise<void> {
  await fixtures.trigger(".cu-warp-on-up-holder", warp.x + " " + warp.y + "\n");
  await fixtures.waitFor("holder", (row) => row.event === "warpArmed", 1_000);
}

async function runAct(
  run: PointerRun,
  target: HolderTarget,
  name: string,
  plan: (view: HolderView) => ActPlan,
  warp?: Point,
): Promise<ActOutcome> {
  const { wire, fixtures } = run;
  const view = await lookHolder(run, target);
  const start = (await pointerSamples(fixtures)).at(-1);
  const { fields, acted } = plan(view);
  if (warp) await armWarp(fixtures, warp);
  const sentAt = Date.now();
  const { reply } = await wire.send(
    "act",
    { ...wire.actEnvelope(), pid: target.holderPid, lookId: view.lookId, ...GRANT, ...fields },
    { timeoutMs: 20_000 },
  );
  const repliedAt = Date.now();
  const cursorState = parseCursorReport((await wire.send("agentCursorState", {})).reply.result);
  await pause(300);
  const all = await pointerSamples(fixtures);
  const end = all.at(-1);
  const during = all.filter((sample) => sample.ts >= sentAt && sample.ts <= repliedAt + 300);
  const reachedActed = during.some((sample) => distance(sample, acted) <= 2);
  const restore = pointerRestoreOf(reply);
  const cursor = cursorState?.cursors.find((entry) => entry.windowId === target.windowId);
  const outcome: ActOutcome = { start, end, reachedActed, restore, cursor };
  run.acts.push(actRecord({ ...outcome, name, reply, acted, changesDuring: during.length }));
  return outcome;
}

function gesturePlan(name: string, view: HolderView): ActPlan {
  const point = pointAt(view, GESTURE_OFFSET.x, GESTURE_OFFSET.y);
  if (name === "click")
    return { fields: { action: "click", target: point.image, params: {} }, acted: point.global };
  if (name === "scroll")
    return {
      fields: { action: "scroll", target: point.image, params: { scrollX: 0, scrollY: 60 } },
      acted: point.global,
    };
  const from = pointAt(view, 0.6, 0.8);
  const to = pointAt(view, 0.9, 0.85);
  return {
    fields: { action: "drag", target: from.image, params: { path: [from.image, to.image] } },
    acted: to.global,
  };
}

async function checkGesture(run: PointerRun, target: HolderTarget, name: string): Promise<void> {
  const outcome = await runAct(run, target, name, (view) => gesturePlan(name, view));
  const back =
    outcome.start !== undefined &&
    outcome.end !== undefined &&
    distance(outcome.start, outcome.end) <= 1;
  run.checks.push({
    name: name + "_pointer_moved_then_restored",
    ok: outcome.reachedActed && back,
    detail: {
      start: plainPoint(outcome.start),
      end: plainPoint(outcome.end),
      reachedActed: outcome.reachedActed,
      restore: isJsonObject(outcome.restore) ? outcome.restore : null,
    },
  });
  if (name === "click")
    run.checks.push({
      name: "click_agent_cursor_drawn_for_foreground",
      ok: outcome.cursor?.target !== undefined,
      detail: { target: outcome.cursor?.target ? { ...outcome.cursor.target } : null },
    });
}

async function checkUserMove(run: PointerRun, target: HolderTarget): Promise<void> {
  const view = await lookHolder(run, target);
  const warpTo = {
    x: Math.round(view.frame.x + view.frame.w * 0.3),
    y: Math.round(view.frame.y + view.frame.h * 0.3),
  };
  const moved = await runAct(
    run,
    target,
    "click_user_moves",
    (current) => gesturePlan("click", current),
    warpTo,
  );
  const warped = (await run.fixtures.rows("holder")).some((row) => row.event === "warped");
  run.checks.push({
    name: "user_move_not_overridden",
    ok: warped ? moved.end !== undefined && distance(moved.end, warpTo) <= 1 : null,
    detail: {
      warped,
      warpTo,
      end: plainPoint(moved.end),
      restore: isJsonObject(moved.restore) ? moved.restore : null,
    },
  });
}

async function restoreFocus(
  run: PointerRun,
  frontBefore: FrontApp | undefined,
  summary: JsonObject,
): Promise<void> {
  const { wire } = run;
  const holder = run.fixtures.instances.get("holder")?.pid;
  if (run.claimed && frontBefore?.pid !== undefined && holder !== undefined)
    summary.focusRestore =
      (
        await wire
          .send(
            "restoreUserFocus",
            {
              session: { ...wire.session },
              foregroundGrant: true,
              pid: frontBefore.pid,
              expectedFrontmostPid: holder,
            },
            { timeoutMs: 5_000 },
          )
          .catch(() => undefined)
      )?.reply.ok ?? null;
  if (run.claimed)
    await wire
      .send("release", { session: { ...wire.session } }, { timeoutMs: 3_000 })
      .catch(() => undefined);
}

function frontSummary(front: FrontApp | undefined): JsonObject | null {
  return front ? { pid: front.pid ?? null, bundleId: front.bundleId ?? null } : null;
}

function pointerVerdict(status: string, checks: Check[]): string {
  if (status !== "complete") return "BLOCKED";
  return checks.some((check) => check.ok === false) ? "FAIL" : "PASS";
}

async function startupProblem(options: Options, summaryPath: string): Promise<string | undefined> {
  const failure = await runnerPreflight(options, summaryPath);
  return failure ? compactPreflightProblemText(failure) : undefined;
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
  if (problem !== undefined) {
    if (problem) console.error(problem);
    return 2;
  }
  await mkdir(options.out, { recursive: true });
  const log = new RequestLog(join(options.out, "requests.jsonl"));
  const wire = new Wire(options.helperSocket, log);
  const frontBefore = await frontApp();
  const build = await buildFixture(join(options.out, "fixture-build"));
  const fixtures = new FixtureSet(join(options.out, "fixture"), build);
  await fixtures.prepare();
  const summary: JsonObject = {
    startedAt: new Date().toISOString(),
    frontBefore: frontSummary(frontBefore),
  };
  const run: PointerRun = { wire, fixtures, checks: [], acts: [], claimed: false };
  const { checks } = run;
  let status = "complete";
  try {
    const target = await setUpHolder(run, options, log);
    for (const name of ["click", "drag", "scroll"]) await checkGesture(run, target, name);
    await checkUserMove(run, target);
  } catch (error) {
    status = "ABORTED(" + (error instanceof Error ? error.message : String(error)) + ")";
  } finally {
    await restoreFocus(run, frontBefore, summary);
    summary.cleanup = await fixtures.quitAll();
    summary.sweptFixturePids = await sweepFixtureProcesses(build);
    await unregisterFixture(build).catch(() => undefined);
    await pause(300);
    summary.frontAfter = frontSummary(await frontApp());
    await log.flush();
  }
  const verdict = pointerVerdict(status, checks);
  Object.assign(summary, {
    status,
    verdict,
    checks: checks.map((check) => ({ ...check })),
    acts: run.acts,
    finishedAt: new Date().toISOString(),
  });
  await writeFile(summaryPath, JSON.stringify(summary, null, 2) + "\n");
  console.log("pointer-restore " + verdict + " " + status + " (" + summaryPath + ")");
  for (const check of checks) console.log("  " + check.name + " " + String(check.ok));
  return verdict === "PASS" ? 0 : 1;
}

process.exit(await main());
