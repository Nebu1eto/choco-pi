import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ThemeColor } from "@earendil-works/pi-coding-agent";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import { parseGitDiff } from "../profile/extensions/lib/changes/patch.ts";
import type {
  ReviewChat,
  ReviewChatContext,
  ReviewChatMessage,
} from "../profile/extensions/review/core/ask.ts";
import { createReviewStore, targetKey } from "../profile/extensions/review/core/store.ts";
import { buildCommentAnchor } from "../profile/extensions/review/core/anchor.ts";
import { hunkWithExpandedContext } from "../profile/extensions/review/core/expand.ts";
import { planReviewSubmission } from "../profile/extensions/review/core/github.ts";
import type { DiffAssessment } from "../profile/extensions/review/core/heuristics.ts";
import type {
  DiffModel,
  ExecRunner,
  ResolvedReviewConfig,
  ReviewComment,
  ReviewRecord,
} from "../profile/extensions/review/core/types.ts";
import {
  openReviewView,
  type OpenReviewViewOptions,
  type ReviewViewHost,
  type ReviewViewResult,
} from "../profile/extensions/review/ui/review-view.ts";
import type { RuntimeValue } from "../profile/extensions/lib/runtime-values.ts";
import { unavailableZentuiLoader } from "./zentui-build.ts";
import { settle } from "./review-safety-fakes.ts";
import { errorMessage } from "@choco-pi/shared/value-guards";
import { compile, obj, oneOf } from "@earendil-works/pi-schema";
import {
  defaultExtensionUIContext,
  makeTerminal,
  makeTui,
  PlainTheme,
} from "./helpers/host-fixtures.ts";
import { mountingCustom } from "./test-fixtures.ts";

const ViewCompletion = compile(
  obj({ action: oneOf(["save", "finish"]), record: obj({}, { open: true }) }, { open: true }),
);

function isReviewViewResult(value: RuntimeValue): value is ReviewViewResult {
  return ViewCompletion.check(value);
}

class DrawingTheme extends PlainTheme {
  broken = false;

  override fg(_color: ThemeColor, text: string): string {
    if (this.broken) throw new Error("draw broke");
    return text;
  }
}

initTheme("dark", false);
const NOW = "2026-03-03T02:00:00.000Z";
const STALE =
  "This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx.";
const PATH = "src/a.ts";
const BASE_TEXT = `${Array.from({ length: 60 }, (_unused, index) => `line ${index + 1}`).join("\n")}\n`;

function modelOf(extraLineInFirstHunk: boolean, headSha = "head"): DiffModel {
  const first = extraLineInFirstHunk
    ? ["@@ -5,1 +5,2 @@", "-line 5", "+line 5 edited", "+line 5b inserted"]
    : ["@@ -5,1 +5,1 @@", "-line 5", "+line 5 edited"];
  const shift = extraLineInFirstHunk ? 1 : 0;
  const raw = [
    `diff --git a/${PATH} b/${PATH}`,
    `--- a/${PATH}`,
    `+++ b/${PATH}`,
    ...first,
    `@@ -30,1 +${30 + shift},1 @@`,
    "-line 30",
    "+line 30 edited",
    "",
  ].join("\n");
  return parseGitDiff(raw, "base", headSha);
}

const ASSESSMENTS: DiffAssessment = {
  files: [{ path: PATH, riskScore: 0, reasons: [], collapsed: false }],
  hunks: [],
  reviewOrder: [PATH],
};
const CONFIG: ResolvedReviewConfig = {
  editor: { command: ["true"], mode: "gui" },
  highlight: { enabled: false, maxFileBytes: 512_000, maxDiffLines: 20_000 },
  heuristics: { riskPatterns: [], collapsePatterns: [] },
};

function recordOf(model: DiffModel, comments: ReviewComment[] = []): ReviewRecord {
  return {
    version: 1,
    repoKey: "repo-key",
    target: { kind: "branch", base: "main" },
    baseSha: model.baseSha,
    headSha: model.headSha,
    cursor: { reviewedHunkIds: [], lastHeadSha: model.headSha },
    comments,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function contextComment(model: DiffModel, line: number): ReviewComment {
  const hunk = model.files[0].hunks[1];
  const above = Array.from({ length: 20 }, (_unused, index) => ({
    kind: "context" as const,
    oldLine: 10 + index,
    newLine: 10 + index + (hunk.newStart - hunk.oldStart),
    text: `line ${10 + index}`,
  }));
  return {
    id: "ctx",
    path: PATH,
    side: "RIGHT",
    line,
    body: "About an unchanged line.",
    anchor: buildCommentAnchor(hunkWithExpandedContext(hunk, { above, below: [] }), "RIGHT", line),
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

async function flush(): Promise<void> {
  for (let round = 0; round < 6; round += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

type Mounted = {
  key(data: string): void;
  screen(): string;
  render(): void;
  completions: ReviewViewResult[];
  editorTexts: string[];
  notices: string[];
  saves: Array<ReturnType<typeof deferred<void>> & { record: ReviewRecord }>;
  savedRecords: ReviewRecord[];
  shutdown(): void;
  breakDrawing(): void;
  ended: Promise<RuntimeValue>;
};

type MountOptions = Partial<OpenReviewViewOptions> & {
  autoSave?: boolean;
  prompts?: Pick<ReviewViewHost, "select" | "input">;
};

type MountRecorders = Pick<
  Mounted,
  "completions" | "editorTexts" | "notices" | "saves" | "savedRecords"
>;

interface MountState {
  stale: boolean;
  component?: Component;
}

function staleGuardedHost(
  showView: ReturnType<typeof mountingCustom>,
  state: MountState,
  recorders: MountRecorders,
  options: { prompts?: MountOptions["prompts"]; hostShutdown: Promise<void> },
): ReviewViewHost {
  const noUi = defaultExtensionUIContext();
  const { prompts, hostShutdown } = options;
  return {
    custom: (factory, customOptions) =>
      Promise.race([
        showView(factory, customOptions),
        hostShutdown.then(() => noUi.custom(factory, customOptions)),
      ]),
    input: (...args) => prompts?.input(...args) ?? Promise.resolve(undefined),
    notify: (message) => {
      if (state.stale) throw new Error(STALE);
      recorders.notices.push(message);
    },
    select: (...args) => prompts?.select(...args) ?? Promise.resolve(undefined),
    setEditorText: (text) => {
      if (state.stale) throw new Error(STALE);
      recorders.editorTexts.push(text);
    },
  };
}

function heldSaveStore(
  recorders: MountRecorders,
  autoSave: boolean,
): OpenReviewViewOptions["store"] {
  return {
    load: () => Promise.resolve(undefined),
    list: () => Promise.resolve([]),
    save: (record) => {
      recorders.savedRecords.push(structuredClone(record));
      if (autoSave) return Promise.resolve();
      const held = { ...deferred<void>(), record: structuredClone(record) };
      recorders.saves.push(held);
      return held.promise;
    },
  };
}

async function mount(options: MountOptions = {}): Promise<Mounted> {
  const recorders: MountRecorders = {
    completions: [],
    editorTexts: [],
    notices: [],
    saves: [],
    savedRecords: [],
  };
  const theme = new DrawingTheme();
  const state: MountState = { stale: false };
  let ready!: () => void;
  const mounted = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const hostShutdown = deferred<void>();
  const showView = mountingCustom({
    tui: makeTui(makeTerminal({ rows: 40 })),
    theme,
    drive: (mountedComponent) => {
      state.component = mountedComponent;
      ready();
    },
    onDone: (value) => {
      if (state.stale) throw new Error(STALE);
      assert.ok(isReviewViewResult(value), "the view completes with a review result");
      recorders.completions.push(value);
    },
  });
  const host = staleGuardedHost(showView, state, recorders, {
    prompts: options.prompts,
    hostShutdown: hostShutdown.promise,
  });
  const ended = openReviewView({
    host,
    store: heldSaveStore(recorders, options.autoSave ?? false),
    styler: { fg: (_color, text) => text, inverse: (text) => text },
    model: modelOf(false),
    assessments: ASSESSMENTS,
    record: recordOf(modelOf(false)),
    config: CONFIG,
    reviewRoot: "/repo",
    now: () => NOW,
    zentuiLoader: unavailableZentuiLoader,
    ...options,
  });
  await mounted;
  const view = state.component;
  assert.ok(view);
  return {
    key: (data) => view.handleInput?.(data),
    screen: () => view.render(140).map(stripTerminalSequences).join("\n"),
    render: () => {
      view.render(140);
    },
    ...recorders,
    shutdown: () => {
      state.stale = true;
      hostShutdown.resolve();
    },
    breakDrawing: () => {
      theme.broken = true;
      view.render(140);
    },
    ended,
  };
}

type LifeEvent = "q1" | "q2" | "A" | "B" | "D";
type Outcomes = {
  a: "resolve" | "reject";
  b: "resolve" | "reject" | "timeout";
  d: "render" | "shutdown";
};
const LEAVE_MS = 25;

type RunResult = { problem: string | undefined; closedAfter: number | undefined };

async function exploreOrderings<E extends string>(
  items: readonly E[],
  allowed: (next: E, prefix: readonly E[]) => boolean,
  run: (order: readonly E[]) => Promise<RunResult>,
): Promise<{ problems: string[]; runs: number }> {
  const problems: string[] = [];
  let runs = 0;
  const rest = (prefix: readonly E[]) => {
    const left = [...items];
    for (const event of prefix) left.splice(left.indexOf(event), 1);
    return left;
  };
  const complete = (prefix: readonly E[]): E[] => {
    const order = [...prefix];
    let left = rest(order);
    while (left.length > 0) {
      const next = left.find((event) => allowed(event, order)) ?? left[0];
      order.push(next);
      left = rest(order);
    }
    return order;
  };
  const visit = async (prefix: readonly E[], known?: RunResult): Promise<void> => {
    const order = complete(prefix);
    let result = known;
    if (!result) {
      runs += 1;
      result = await run(order);
      if (result.problem) problems.push(`${order.join(",")}: ${result.problem}`);
    }
    if (prefix.length === items.length) return;
    if (result.closedAfter !== undefined && result.closedAfter <= prefix.length) return;
    for (const next of rest(prefix)) {
      if (!allowed(next, prefix)) continue;
      const child = [...prefix, next];
      const same = complete(child).join(",") === order.join(",");
      await visit(child, same ? result : undefined);
    }
  };
  await visit([]);
  return { problems, runs };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type HeldSave = Mounted["saves"][number];

class LifecycleRun {
  readonly view: Mounted;
  readonly outcomes: Outcomes;
  finishSave: HeldSave | undefined;
  leaveSave: HeldSave | undefined;
  leftOrDisrupted = false;
  finishShouldComplete = false;
  endedFromOutside = false;
  closedAfter: number | undefined;

  constructor(view: Mounted, outcomes: Outcomes) {
    this.view = view;
    this.outcomes = outcomes;
  }

  result(problem: string | undefined): RunResult {
    return { problem, closedAfter: this.closedAfter };
  }

  leaveTimesOut(): boolean {
    return this.leaveSave !== undefined && this.outcomes.b === "timeout";
  }

  apply(event: LifeEvent): void {
    if (event === "q1" || event === "q2") this.leave(event);
    else if (event === "A") this.settleFinish();
    else if (event === "B") this.settleLeave();
    else this.disrupt();
  }

  leave(event: "q1" | "q2"): void {
    const before = this.view.saves.length;
    this.view.key("q");
    if (event === "q1" && this.view.saves.length > before) this.leaveSave = this.view.saves[before];
    this.leftOrDisrupted = true;
  }

  settleFinish(): void {
    if (!this.finishSave) return;
    if (this.outcomes.a === "reject") {
      this.finishSave.reject(new Error("disk A"));
      return;
    }
    if (!this.leftOrDisrupted) this.finishShouldComplete = true;
    this.finishSave.resolve();
  }

  settleLeave(): void {
    if (!this.leaveSave) return;
    if (this.outcomes.b === "resolve") this.leaveSave.resolve();
    else if (this.outcomes.b === "reject") this.leaveSave.reject(new Error("disk B"));
  }

  disrupt(): void {
    this.leftOrDisrupted = true;
    if (this.outcomes.d === "render") {
      this.view.breakDrawing();
      return;
    }
    if (this.view.completions.length === 0) this.endedFromOutside = true;
    this.view.shutdown();
  }

  noteClose(eventsApplied: number): void {
    if (this.closedAfter !== undefined) return;
    if (this.view.completions.length > 0 || this.endedFromOutside) this.closedAfter = eventsApplied;
  }

  problem(): string | undefined {
    const { completions, editorTexts } = this.view;
    const closes = completions.length + (this.endedFromOutside ? 1 : 0);
    if (closes !== 1) return `closed ${closes} times`;
    if (this.endedFromOutside && completions.length > 0) return "completed after the session ended";
    const finished = completions[0]?.action === "finish";
    if (finished !== this.finishShouldComplete) {
      return `finish completed: ${finished}, expected ${this.finishShouldComplete}`;
    }
    if (editorTexts.length !== (this.finishShouldComplete ? 1 : 0)) {
      return `editor written ${editorTexts.length} times`;
    }
    return undefined;
  }
}

async function runLifecycle(
  start: "open" | "finishing",
  order: readonly LifeEvent[],
  outcomes: Outcomes,
): Promise<RunResult> {
  const view = await mount({ limits: { leaveSaveMs: LEAVE_MS } });
  const run = new LifecycleRun(view, outcomes);
  if (start === "finishing") {
    view.key("S");
    await flush();
    run.finishSave = view.saves[0];
    if (!run.finishSave) return run.result("Finish did not start its save");
  }
  for (const [index, event] of order.entries()) {
    if (event === "B" && run.leaveTimesOut()) await sleep(LEAVE_MS * 2);
    else run.apply(event);
    await flush();
    run.noteClose(index + 1);
  }
  for (const save of view.saves) save.resolve();
  await flush();
  return run.result(run.problem());
}

for (const start of ["open", "finishing"] as const) {
  for (const disruption of ["none", "render", "shutdown"] as const) {
    test(`from ${start}, with disruption ${disruption}, every ordering of q, q again and the saves closes the review once and writes the editor only for an uncancelled Finish`, async (t) => {
      const rejections: string[] = [];
      const listener = (reason: RuntimeValue) => {
        rejections.push(errorMessage(reason));
      };
      process.on("unhandledRejection", listener);
      t.after(() => {
        process.off("unhandledRejection", listener);
      });
      const items: LifeEvent[] = ["q1", "q2", "B"];
      if (start === "finishing") items.push("A");
      if (disruption !== "none") items.push("D");
      const failures: string[] = [];
      let runs = 0;
      for (const a of start === "finishing"
        ? (["resolve", "reject"] as const)
        : (["resolve"] as const)) {
        for (const b of ["resolve", "reject", "timeout"] as const) {
          const explored = await exploreOrderings(
            items,
            (next, prefix) => next !== "q2" || prefix.includes("q1"),
            (order) =>
              runLifecycle(start, order, {
                a,
                b,
                d: disruption === "shutdown" ? "shutdown" : "render",
              }),
          );
          runs += explored.runs;
          failures.push(...explored.problems.map((problem) => `A=${a} B=${b} ${problem}`));
        }
      }
      await flush();
      t.diagnostic(`${runs} runs`);
      assert.deepEqual(
        failures.slice(0, 5),
        [],
        `${failures.length} of ${runs} runs broke a guarantee`,
      );
      assert.deepEqual(rejections.slice(0, 3), []);
    });
  }
}

type Step = "refresh" | "context" | "reveal";
type StepOutcome = "completes" | "fails" | "timeout";
type WaitEvent = "start" | "settle" | "S" | "q";
const FINISH_MS = 30;

function hiddenScenario() {
  const revealed = parseGitDiff(
    [
      "diff --git a/.env b/.env",
      "--- a/.env",
      "+++ b/.env",
      "@@ -1,2 +1,3 @@",
      " A=1",
      "+TOKEN=new",
      " B=2",
      "",
    ].join("\n"),
    "base",
    "head",
  ).files[0];
  const model: DiffModel = {
    baseSha: "base",
    headSha: "head",
    files: [{ ...revealed, hunks: [] }],
    hidden: [".env"],
  };
  const comment: ReviewComment = {
    id: "env",
    path: ".env",
    side: "RIGHT",
    line: 1,
    body: "Rotate it.",
    anchor: buildCommentAnchor(revealed.hunks[0], "RIGHT", 2),
    createdAt: NOW,
    updatedAt: NOW,
  };
  return { model, comment, revealed };
}

type Expected = "new" | "old" | "marked";

function expectedExport(step: Step, order: readonly WaitEvent[], outcome: StepOutcome): Expected {
  let started = false;
  let landed: "completes" | "fails" | undefined;
  let waiting = false;
  const now = (): Expected => {
    if (!started) return "old";
    if (!landed) return "marked";
    if (landed === "completes") return "new";
    return "marked";
  };
  for (const event of order) {
    if (event === "start") started = true;
    else if (event === "settle") {
      if (outcome !== "timeout") landed = outcome;
      if (waiting) return outcome === "completes" ? "new" : "marked";
    } else if (event === "S") {
      if (started && !landed) waiting = true;
      else return now();
    } else if (event === "q") {
      return now();
    }
  }
  return "marked";
}

async function runStep(
  step: Step,
  order: readonly WaitEvent[],
  outcome: StepOutcome,
): Promise<RunResult> {
  let closedAfter: number | undefined;
  const problem = await stepProblem(step, order, outcome, (applied) => {
    closedAfter ??= applied;
  });
  return { problem, closedAfter };
}

type Gate = ReturnType<typeof deferred<void>>;

type GatedReads = { hold: boolean; fail: boolean; pending: Gate[] };

type StepFixture = {
  options: Partial<OpenReviewViewOptions>;
  lines: { old: number; new: number };
  gate: Gate;
  reads: GatedReads;
};

function gatedReadRunner(reads: GatedReads): ExecRunner {
  return async () => {
    if (reads.fail) throw new Error("git show failed");
    if (reads.hold) {
      const wait = deferred<void>();
      reads.pending.push(wait);
      await wait.promise;
      if (reads.fail) throw new Error("git show failed");
    }
    return { stdout: BASE_TEXT, stderr: "", code: 0 };
  };
}

function refreshStepOptions(gate: Gate): Partial<OpenReviewViewOptions> {
  const first = modelOf(false);
  const moved = modelOf(true);
  const anchor = buildCommentAnchor(first.files[0].hunks[1], "RIGHT", 30);
  return {
    model: first,
    record: recordOf(first, [
      {
        id: "c",
        path: PATH,
        side: "RIGHT",
        line: 30,
        body: "b",
        anchor,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ]),
    reload: () => gate.promise.then(() => moved),
  };
}

function contextStepOptions(reads: GatedReads): Partial<OpenReviewViewOptions> {
  const first = modelOf(false);
  const moved = modelOf(true);
  return {
    model: first,
    record: recordOf(first, [{ ...contextComment(first, 20), id: "c" }]),
    execRunner: gatedReadRunner(reads),
    reload: () => Promise.resolve(moved),
  };
}

function revealStepOptions(gate: Gate): Partial<OpenReviewViewOptions> {
  const hidden = hiddenScenario();
  return {
    model: hidden.model,
    record: recordOf(hidden.model, [{ ...hidden.comment, id: "c" }]),
    revealFile: () => gate.promise.then(() => ({ file: hidden.revealed })),
  };
}

function stepFixture(step: Step): StepFixture {
  const gate = deferred<void>();
  gate.promise.catch(() => {});
  const reads: GatedReads = { hold: false, fail: false, pending: [] };
  if (step === "refresh") {
    return { options: refreshStepOptions(gate), lines: { old: 30, new: 31 }, gate, reads };
  }
  if (step === "context") {
    return { options: contextStepOptions(reads), lines: { old: 20, new: 21 }, gate, reads };
  }
  return { options: revealStepOptions(gate), lines: { old: 1, new: 2 }, gate, reads };
}

function releaseReads(reads: GatedReads): void {
  for (const wait of reads.pending) wait.resolve();
}

function settleStep(fixture: StepFixture, outcome: "completes" | "fails"): void {
  if (outcome === "completes") {
    fixture.reads.hold = false;
    fixture.gate.resolve();
  } else {
    fixture.reads.fail = true;
    fixture.gate.reject(new Error("read failed"));
  }
  releaseReads(fixture.reads);
}

function applyStepEvent(
  view: Mounted,
  step: Step,
  event: WaitEvent,
  outcome: StepOutcome,
  fixture: StepFixture,
): void {
  if (event === "start") view.key(step === "reveal" ? "v" : "r");
  else if (event === "S") view.key("S");
  else if (event === "q") view.key("q");
  else if (outcome !== "timeout") settleStep(fixture, outcome);
}

function exportedLineMatches(
  expected: Expected,
  marked: boolean,
  line: number,
  lines: StepFixture["lines"],
): boolean {
  if (expected === "new") return !marked && line === lines.new;
  if (expected === "marked") return marked;
  return marked || line === lines.old;
}

function editorProblem(result: ReviewViewResult, marked: boolean, editorTexts: readonly string[]) {
  if (result.action !== "finish") {
    return editorTexts.length === 0 ? undefined : "the editor was written without a Finish";
  }
  const markdown = result.markdown ?? "";
  if (marked && !/outdated|not confirmed/u.test(markdown))
    return "Markdown presents a marked comment as current";
  if (editorTexts.length !== 1) return `editor written ${editorTexts.length} times`;
  return undefined;
}

function exportProblem(
  view: Mounted,
  expected: Expected,
  lines: StepFixture["lines"],
): string | undefined {
  if (view.completions.length !== 1) return `${view.completions.length} completions`;
  const result = view.completions[0];
  const exported = result.record.comments.find((entry) => entry.id === "c");
  if (!exported) return "the comment is missing";
  const marked = exported.stale !== undefined;
  if (!exportedLineMatches(expected, marked, exported.line, lines))
    return `expected ${expected}, exported line ${exported.line} stale ${exported.stale ?? "none"}`;
  return editorProblem(result, marked, view.editorTexts);
}

async function stepProblem(
  step: Step,
  order: readonly WaitEvent[],
  outcome: StepOutcome,
  closedAt: (applied: number) => void,
): Promise<string | undefined> {
  const fixture = stepFixture(step);
  const view = await mount({
    ...fixture.options,
    autoSave: true,
    limits: { finishWaitMs: FINISH_MS },
  });
  view.render();
  await flush();
  fixture.reads.hold = true;
  for (const [index, event] of order.entries()) {
    if (event === "settle" && outcome === "timeout") await sleep(FINISH_MS * 2);
    else applyStepEvent(view, step, event, outcome, fixture);
    await flush();
    if (view.completions.length > 0) closedAt(index + 1);
    view.render();
  }
  await sleep(FINISH_MS * 2);
  await flush();
  fixture.reads.hold = false;
  fixture.gate.resolve();
  releaseReads(fixture.reads);
  await flush();
  return exportProblem(view, expectedExport(step, order, outcome), fixture.lines);
}

for (const step of ["refresh", "context", "reveal"] as const) {
  test(`every ordering of a ${step} with Finish and q exports each line as current or marked, never stale`, async (t) => {
    const failures: string[] = [];
    let runs = 0;
    const items: readonly WaitEvent[] = ["start", "settle", "S", "q"];
    for (const outcome of ["completes", "fails", "timeout"] as const) {
      const explored = await exploreOrderings(
        items,
        (next, prefix) => next !== "settle" || prefix.includes("start"),
        (order) => runStep(step, order, outcome),
      );
      runs += explored.runs;
      failures.push(...explored.problems.map((problem) => `${outcome} ${problem}`));
    }
    t.diagnostic(`${runs} runs`);
    assert.deepEqual(failures.slice(0, 6), [], `${failures.length} of ${runs} runs`);
  });
}

function tableDiff(variant = false): DiffModel {
  const raw = [
    `diff --git a/${PATH} b/${PATH}`,
    `--- a/${PATH}`,
    `+++ b/${PATH}`,
    "@@ -5,5 +5,6 @@",
    " line 5",
    " line 6",
    "-line 7",
    "+line 7 edited",
    "+line 7b",
    " line 8",
    " line 9",
    "@@ -30,3 +31,3 @@",
    " line 30",
    "-line 31",
    variant ? "+line 31 changed differently" : "+line 31 edited",
    " line 32",
    "diff --git a/src/b.ts b/src/b.ts",
    "--- a/src/b.ts",
    "+++ b/src/b.ts",
    "@@ -1,2 +1,3 @@",
    " a",
    "+B",
    " c",
    "",
  ].join("\n");
  return parseGitDiff(raw, "base", "head");
}

type Row = {
  name: string;
  comment: ReviewComment;
  expected: { status: "placed"; line: number; startLine?: number } | { status: "outdated" };
};

function commentAt(
  id: string,
  path: string,
  side: "LEFT" | "RIGHT",
  storedLine: number,
  anchor: ReviewComment["anchor"],
  storedStart?: number,
): ReviewComment {
  const entry: ReviewComment = {
    id,
    path,
    side,
    line: storedLine,
    body: `about ${id}`,
    anchor,
    createdAt: NOW,
    updatedAt: NOW,
  };
  if (storedStart !== undefined) entry.startLine = storedStart;
  return entry;
}

function withoutPosition(anchor: ReviewComment["anchor"]) {
  const { position: _position, ...old } = anchor;
  return old;
}

function contextAboveLine30() {
  return Array.from({ length: 20 }, (_unused, index) => ({
    kind: "context" as const,
    oldLine: 10 + index,
    newLine: 11 + index,
    text: `line ${10 + index}`,
  }));
}

function tableRows(): Row[] {
  const diff = tableDiff();
  const first = diff.files[0].hunks[0];
  const second = diff.files[0].hunks[1];
  const short = diff.files[1].hunks[0];
  const other = tableDiff(true).files[0].hunks[1];
  const above = contextAboveLine30();
  return [
    {
      name: "new, with position",
      comment: commentAt("new", PATH, "RIGHT", 70, buildCommentAnchor(first, "RIGHT", 7)),
      expected: { status: "placed", line: 7 },
    },
    {
      name: "old, unique snippet",
      comment: commentAt(
        "unique",
        PATH,
        "RIGHT",
        80,
        withoutPosition(buildCommentAnchor(first, "RIGHT", 8)),
      ),
      expected: { status: "placed", line: 8 },
    },
    {
      name: "old, ambiguous snippet",
      comment: commentAt(
        "ambiguous",
        "src/b.ts",
        "RIGHT",
        2,
        withoutPosition(buildCommentAnchor(short, "RIGHT", 2)),
      ),
      expected: { status: "outdated" },
    },
    {
      name: "text changed",
      comment: commentAt("changed", PATH, "RIGHT", 32, buildCommentAnchor(other, "RIGHT", 32)),
      expected: { status: "outdated" },
    },
    {
      name: "file gone",
      comment: commentAt("gone", "src/gone.ts", "RIGHT", 3, buildCommentAnchor(first, "RIGHT", 7)),
      expected: { status: "outdated" },
    },
    {
      name: "expanded context",
      comment: commentAt(
        "context",
        PATH,
        "RIGHT",
        2,
        buildCommentAnchor(hunkWithExpandedContext(second, { above, below: [] }), "RIGHT", 20),
      ),
      expected: { status: "placed", line: 20 },
    },
    {
      name: "range",
      comment: commentAt("range", PATH, "RIGHT", 3, buildCommentAnchor(first, "RIGHT", 10, 8), 1),
      expected: { status: "placed", line: 10, startLine: 8 },
    },
    {
      name: "LEFT, a deleted line",
      comment: commentAt("left", PATH, "LEFT", 99, buildCommentAnchor(second, "LEFT", 31)),
      expected: { status: "placed", line: 31 },
    },
  ];
}

type Answer = { status: "placed"; line: number; startLine?: number } | { status: "outdated" };

function fromRecord(comment: ReviewComment | undefined): Answer | undefined {
  if (!comment) return undefined;
  if (comment.stale) return { status: "outdated" };
  return comment.startLine === undefined
    ? { status: "placed", line: comment.line }
    : { status: "placed", line: comment.line, startLine: comment.startLine };
}

function fromMarkdown(markdown: string, comment: ReviewComment): Answer {
  const header = markdown
    .split("\n")
    .find(
      (line, index, all) => line.startsWith("#### ") && all[index + 2] === `about ${comment.id}`,
    );
  if (!header || / — (outdated|not confirmed)/u.test(header)) return { status: "outdated" };
  const match = /:(\d+)(?: \(lines (\d+)-(\d+)\))? \(/u.exec(header);
  if (!match) return { status: "outdated" };
  return match[2] === undefined
    ? { status: "placed", line: Number(match[1]) }
    : { status: "placed", line: Number(match[3]), startLine: Number(match[2]) };
}

function fromPlan(plan: ReturnType<typeof planReviewSubmission>, id: string): Answer | undefined {
  const inline = plan.placedComments.find((entry) => entry.commentId === id);
  if (inline) {
    return inline.startLine === undefined
      ? { status: "placed", line: inline.line }
      : { status: "placed", line: inline.line, startLine: inline.startLine };
  }
  const body = plan.demotedComments.find((entry) => entry.commentId === id);
  if (!body) return undefined;
  if (body.reason !== "outside-diff") return { status: "outdated" };
  return body.startLine === undefined
    ? { status: "placed", line: body.line }
    : { status: "placed", line: body.line, startLine: body.startLine };
}

type SubmissionPlan = ReturnType<typeof planReviewSubmission>;

function rowMismatches(
  row: Row,
  finish: ReviewViewResult | undefined,
  plans: { kept: SubmissionPlan; moved: SubmissionPlan },
): string[] {
  const answers = {
    view: fromRecord(finish?.record.comments.find((entry) => entry.id === row.comment.id)),
    markdown: fromMarkdown(finish?.markdown ?? "", row.comment),
    "plan, head kept": fromPlan(plans.kept, row.comment.id),
    "plan, head moved": fromPlan(plans.moved, row.comment.id),
  };
  return Object.entries(answers)
    .filter(([, answer]) => JSON.stringify(answer) !== JSON.stringify(row.expected))
    .map(([consumer, answer]) => `${row.name} / ${consumer}: ${JSON.stringify(answer)}`);
}

async function refreshThenFinish(view: Mounted) {
  view.render();
  await flush();
  const outdatedShown = /\((\d+) outdated\)/u.exec(view.screen())?.[1];
  view.key("r");
  await flush();
  view.render();
  await flush();
  const afterRefresh = structuredClone(view.savedRecords.at(-1));
  view.key("S");
  await flush();
  return { outdatedShown, afterRefresh, finish: view.completions[0] };
}

test("the view, the record after a refresh, Finish's Markdown and the pull-request plan (head kept or moved) agree on where each kind of comment is", async () => {
  const diff = tableDiff();
  const rows = tableRows();
  const record: ReviewRecord = {
    ...recordOf(
      diff,
      rows.map((row) => row.comment),
    ),
    body: "Summary.",
  };
  const runner: ExecRunner = () => Promise.resolve({ stdout: BASE_TEXT, stderr: "", code: 0 });

  const view = await mount({
    autoSave: true,
    model: diff,
    record,
    execRunner: runner,
    reload: () => settle(() => tableDiff()),
  });
  const { outdatedShown, afterRefresh, finish } = await refreshThenFinish(view);
  assert.equal(finish?.action, "finish");
  const expandedContext = finish?.expandedContext;

  assert.ok(expandedContext, "Finish returns the context it revealed");
  const plan = (headSha: string) =>
    planReviewSubmission({
      record,
      pullRequest: { owner: "o", repo: "r", number: 1 },
      event: "COMMENT",
      currentHeadSha: headSha,
      currentDiff: diff,
      expandedContext,
    });
  const plans = { kept: plan(record.headSha), moved: plan("moved-head") };
  assert.deepEqual(
    rows.flatMap((row) => rowMismatches(row, finish, plans)),
    [],
  );
  assert.equal(
    Number(outdatedShown),
    rows.filter((row) => row.expected.status === "outdated").length,
  );
  assert.equal(afterRefresh, undefined, "a refresh saves nothing by itself");
});

test("a leave-save that hangs gives up after its limit; the review stays open and says so, and q then leaves", async () => {
  const view = await mount({ limits: { leaveSaveMs: LEAVE_MS } });
  view.key("q");
  await flush();
  assert.match(view.screen(), /q again leaves without saving/u);
  await sleep(LEAVE_MS * 3);
  await flush();
  assert.equal(view.completions.length, 0);
  assert.match(view.screen(), /took longer than .* Leave again to close without saving/u);
  view.key("q");
  await flush();
  assert.equal(view.completions.length, 1);
  view.saves[0]?.resolve();
  await flush();
  assert.equal(view.completions.length, 1, "the late save resurrects nothing");
});

const PR_RECORD = (model: DiffModel, comments: ReviewComment[] = []): ReviewRecord => ({
  ...recordOf(model, comments),
  target: { kind: "pr", number: 7 },
});

type LeaveFailure = "rejects" | "times out";

function closedWithSaveProblems(label: string, view: Mounted, next: "q" | "S"): string[] {
  const done = view.completions[0];
  if (view.completions.length !== 1) return [`${label}: ${view.completions.length} completions`];
  if (done?.action !== (next === "S" ? "finish" : "save")) return [`${label}: ${done?.action}`];
  return [];
}

async function failedSaveStaysOpenProblems(label: string, view: Mounted): Promise<string[]> {
  const failures: string[] = [];
  const closes = () => view.completions.length;
  if (closes() !== 0) failures.push(`${label}: closed on a failed save`);
  if (!/disk still full/u.test(view.screen())) failures.push(`${label}: not told`);
  view.key("q");
  await flush();
  if (closes() === 0) {
    view.saves.at(-1)?.reject(new Error("disk still full"));
    await flush();
    view.key("q");
    await flush();
  }
  if (closes() !== 1) failures.push(`${label}: cannot leave (${closes()})`);
  if (view.editorTexts.length !== 0) failures.push(`${label}: editor written`);
  return failures;
}

async function failLeaveSave(view: Mounted, failure: LeaveFailure): Promise<void> {
  view.key("q");
  await flush();
  if (failure === "rejects") view.saves[0]?.reject(new Error("disk full"));
  else await sleep(LEAVE_MS * 2);
  await flush();
}

async function leaveSaveRecoveryProblems(
  failure: LeaveFailure,
  edit: boolean,
  next: "q" | "S",
  store: "working" | "failing",
): Promise<string[]> {
  const view = await mount({ limits: { leaveSaveMs: LEAVE_MS } });
  const closes = () => view.completions.length;
  await failLeaveSave(view, failure);
  const label = `edit=${edit} next=${next} store=${store}`;
  if (closes() !== 0) return [`${label}: closed after the failed save`];
  if (edit) view.key("m");
  await flush();
  const attemptsBefore = view.saves.length;
  view.key(next);
  await flush();
  const attempted = view.saves.length > attemptsBefore;
  if (!edit && next === "q") {
    return attempted || closes() !== 1 ? [`${label}: did not close at once`] : [];
  }
  const attempt = view.saves.at(-1);
  if (!attempted || attempt === undefined) {
    return [`${label}: closed or stayed without trying to save`];
  }
  const failures: string[] = [];
  if (edit && attempt.record.cursor.reviewedHunkIds.length === 0) {
    failures.push(`${label}: the save does not hold the mark`);
  }
  if (store === "working") attempt.resolve();
  else attempt.reject(new Error("disk still full"));
  await flush();
  if (store === "working") return [...failures, ...closedWithSaveProblems(label, view, next)];
  return [...failures, ...(await failedSaveStaysOpenProblems(label, view))];
}

for (const failure of ["rejects", "times out"] as const) {
  test(`after a leave-save that ${failure}, work done later is saved or the user is told before closing`, async (t) => {
    const failures: string[] = [];
    let runs = 0;
    for (const edit of [true, false]) {
      for (const next of ["q", "S"] as const) {
        for (const store of ["working", "failing"] as const) {
          runs += 1;
          failures.push(...(await leaveSaveRecoveryProblems(failure, edit, next, store)));
        }
      }
    }
    t.diagnostic(`${runs} runs`);
    assert.deepEqual(failures, []);
  });
}

type CancelPoint = "outcome" | "summary" | "wait" | "save";

type PromptGate = ReturnType<typeof deferred<string | undefined>>;

async function driveFinishUntil(
  view: Mounted,
  at: CancelPoint,
  prompts: { select: PromptGate; input: PromptGate },
): Promise<void> {
  if (at === "wait") view.key("r");
  await flush();
  view.key("S");
  await flush();
  if (at !== "outcome") {
    prompts.select.resolve("Approve");
    await flush();
  }
  if (at === "wait" || at === "save") {
    prompts.input.resolve("Ship it.");
    await flush();
  }
}

function leaveSaveVerdictProblems(
  label: string,
  at: CancelPoint,
  leaveSave: HeldSave | undefined,
): string[] {
  const failures: string[] = [];
  const expected = at === "save" ? "approve" : undefined;
  if (leaveSave?.record.verdict !== expected) {
    failures.push(`${label}: leave-save verdict ${leaveSave?.record.verdict ?? "none"}`);
  }
  if (at !== "save" && leaveSave?.record.body !== undefined) failures.push(`${label}: body stored`);
  return failures;
}

function savedOnlyProblems(label: string, view: Mounted): string[] {
  const failures: string[] = [];
  if (view.completions.length !== 1)
    failures.push(`${label}: ${view.completions.length} completions`);
  if (view.completions[0]?.action !== "save")
    failures.push(`${label}: ${view.completions[0]?.action}`);
  if (view.editorTexts.length !== 0) failures.push(`${label}: editor written`);
  return failures;
}

async function cancelledFinishProblems(
  at: CancelPoint,
  leaveStore: "working" | "failing",
): Promise<string[]> {
  const failures: string[] = [];
  const select = deferred<string | undefined>();
  const input = deferred<string | undefined>();
  const refresh = deferred<DiffModel>();
  refresh.promise.catch(() => {});
  const model = modelOf(false);
  const view = await mount({
    model,
    record: PR_RECORD(model),
    prompts: { select: () => select.promise, input: () => input.promise },
    reload: () => refresh.promise,
    limits: { finishWaitMs: 5_000, leaveSaveMs: LEAVE_MS },
  });
  await driveFinishUntil(view, at, { select, input });
  const label = `${at} leave=${leaveStore}`;
  if (at === "save" && view.saves.length !== 1)
    failures.push(`${label}: Finish's save not started`);
  view.key("q");
  await flush();
  select.resolve("Approve");
  input.resolve("Ship it.");
  refresh.resolve(model);
  await flush();
  const leaveSave = view.saves.at(-1);
  failures.push(...leaveSaveVerdictProblems(label, at, leaveSave));
  if (leaveStore === "working") leaveSave?.resolve();
  else leaveSave?.reject(new Error("disk"));
  for (const save of view.saves.slice(0, -1)) save.resolve();
  await flush();
  if (leaveStore === "failing") {
    view.key("q");
    await flush();
  }
  return [...failures, ...savedOnlyProblems(label, view)];
}

test("a Finish cancelled at each await never stores a verdict the user did not commit", async (t) => {
  const failures: string[] = [];
  let runs = 0;
  for (const at of ["outcome", "summary", "wait", "save"] as const) {
    for (const leaveStore of ["working", "failing"] as const) {
      runs += 1;
      failures.push(...(await cancelledFinishProblems(at, leaveStore)));
    }
  }
  t.diagnostic(`${runs} runs`);
  assert.deepEqual(failures, []);
});

function lineThirtyRecord(model: DiffModel): ReviewRecord {
  const anchor = buildCommentAnchor(model.files[0].hunks[1], "RIGHT", 30);
  return recordOf(model, [
    {
      id: "c",
      path: PATH,
      side: "RIGHT",
      line: 30,
      body: "b",
      anchor,
      createdAt: NOW,
      updatedAt: NOW,
    },
  ]);
}

function laterSaveProblem(
  label: string,
  work: "completes" | "fails",
  comment: ReviewComment | undefined,
): string | undefined {
  if (work === "fails") {
    return comment?.stale === "unconfirmed"
      ? undefined
      : `${label}: exported ${comment?.line} as current after a failed read`;
  }
  if (comment?.stale !== undefined) return `${label}: still marked ${comment?.stale}`;
  if (comment?.line !== 31) return `${label}: line ${comment?.line}`;
  return undefined;
}

type FinishSave = "fails" | "succeeds";
type WorkOutcome = "completes" | "fails";

async function savedFinishRecordProblem(
  label: string,
  view: Mounted,
  finishing: HeldSave | undefined,
  settleWork: () => void,
): Promise<string | undefined> {
  finishing?.resolve();
  await flush();
  settleWork();
  await flush();
  if (
    view.completions.length !== 1 ||
    view.completions[0]?.record.comments[0]?.stale !== "unconfirmed"
  ) {
    return `${label}: the finished record is not the one saved`;
  }
  return undefined;
}

async function laterSaveProblems(
  label: string,
  view: Mounted,
  finishing: HeldSave | undefined,
  work: WorkOutcome,
): Promise<string[]> {
  const failures: string[] = [];
  const later = view.saves.at(-1);
  const problem =
    later === finishing
      ? `${label}: no later save`
      : laterSaveProblem(label, work, later?.record.comments[0]);
  if (problem !== undefined) failures.push(problem);
  later?.resolve();
  await flush();
  if (view.completions.length !== 1)
    failures.push(`${label}: ${view.completions.length} completions`);
  return failures;
}

async function unconfirmedMarkProblems(
  finishSave: FinishSave,
  work: WorkOutcome,
  next: "q" | "S",
): Promise<string[]> {
  const failures: string[] = [];
  const first = modelOf(false);
  const moved = modelOf(true);
  const gate = deferred<DiffModel>();
  gate.promise.catch(() => {});
  const view = await mount({
    model: first,
    record: lineThirtyRecord(first),
    reload: () => gate.promise,
    limits: { finishWaitMs: 20, leaveSaveMs: LEAVE_MS },
  });
  view.key("r");
  await flush();
  view.key("S");
  await sleep(60);
  await flush();
  const label = `finishSave=${finishSave} work=${work} next=${next}`;
  const finishing = view.saves[0];
  if (finishing?.record.comments[0]?.stale !== "unconfirmed") {
    failures.push(`${label}: Finish did not mark it unconfirmed`);
  }
  if (finishSave === "succeeds") {
    const problem = await savedFinishRecordProblem(label, view, finishing, () => {
      gate.resolve(moved);
    });
    return problem === undefined ? failures : [...failures, problem];
  }
  finishing?.reject(new Error("disk"));
  await flush();
  if (work === "completes") gate.resolve(moved);
  else gate.reject(new Error("git gone"));
  await flush();
  await flush();
  view.key(next);
  await flush();
  return [...failures, ...(await laterSaveProblems(label, view, finishing, work))];
}

function unconfirmedMarkCases(): Array<[FinishSave, WorkOutcome, "q" | "S"]> {
  const cases: Array<[FinishSave, WorkOutcome, "q" | "S"]> = [];
  for (const work of ["completes", "fails"] as const) {
    for (const next of ["q", "S"] as const) cases.push(["fails", work, next]);
  }
  cases.push(["succeeds", "completes", "q"]);
  return cases;
}

test("an unconfirmed mark from a timed-out wait is re-established by the next save", async (t) => {
  const failures: string[] = [];
  let runs = 0;
  for (const [finishSave, work, next] of unconfirmedMarkCases()) {
    runs += 1;
    failures.push(...(await unconfirmedMarkProblems(finishSave, work, next)));
  }
  t.diagnostic(`${runs} runs`);
  assert.deepEqual(failures, []);
});

test("while closing, keys other than leaving change nothing", async () => {
  const view = await mount();
  view.key("q");
  await flush();
  view.key("m");
  await flush();
  assert.match(view.screen(), /0 reviewed/u);
  assert.match(view.screen(), /q again leaves without saving/u);
  view.saves[0]?.resolve();
  await flush();
  assert.equal(view.completions.length, 1);
  assert.deepEqual(
    view.completions[0]?.record.cursor.reviewedHunkIds,
    [],
    "the reported record is the one saved",
  );
  assert.deepEqual(view.saves[0]?.record.cursor.reviewedHunkIds, []);
});

test("a leave-save that stalls past its limit and lands after a newer save does not overwrite the newer record on disk", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "choco-pi-z1-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const gates: Array<() => void> = [];
  let holdNext = true;
  const real = createReviewStore(directory, undefined, {
    cleanup: false,
    beforeWrite: () => {
      if (!holdNext) return Promise.resolve();
      holdNext = false;
      return new Promise<void>((release) => gates.push(release));
    },
  });
  const view = await mount({ store: real, limits: { leaveSaveMs: LEAVE_MS } });
  view.key("q");
  await sleep(LEAVE_MS * 3);
  await flush();
  assert.equal(view.completions.length, 0, "the stalled save reopened the view");
  view.key("c");
  view.key("Persist me.");
  view.key("\r");
  await flush();
  view.key("q");
  for (let round = 0; round < 50 && view.completions.length === 0; round += 1) await sleep(2);
  assert.equal(view.completions.length, 1);
  gates[0]?.();
  await sleep(20);
  const saved = await real.load("repo-key", targetKey({ kind: "branch", base: "main" }));
  assert.deepEqual(
    saved?.comments.map((entry) => entry.body),
    ["Persist me."],
  );
});

class QuietChat implements ReviewChat {
  readonly messages: ReviewChatMessage[] = [];
  readonly pending = false;
  readonly status = {};
  readonly asked: string[] = [];
  ask(question: string, _context: ReviewChatContext): Promise<void> {
    this.asked.push(question);
    return Promise.resolve();
  }
  onUpdate(_listener: () => void): () => void {
    return () => {};
  }
  setModel(query: string): Promise<string> {
    return Promise.resolve(query);
  }
  setThinkingLevel(level: string): Promise<string> {
    return Promise.resolve(level);
  }
  async reload(): Promise<void> {}
  async prepare(): Promise<void> {}
  commands() {
    return [];
  }
  toolDefinition(): RuntimeValue {
    return undefined;
  }
  async runCommand(): Promise<void> {}
  dispose(): void {}
}

test("with the chat focused, q after /quit closes the review at once and types nothing into the chat", async () => {
  const chat = new QuietChat();
  const view = await mount({ createReviewChat: () => chat });
  view.key("a");
  await flush();
  view.key("/quit");
  view.key("\r");
  await flush();
  assert.equal(view.saves.length, 1, "/quit started the save");
  view.key("q");
  await flush();
  assert.equal(view.completions.length, 1, "q closed the review at once");
  view.saves[0]?.resolve();
  await flush();
  assert.equal(view.completions.length, 1);
  assert.deepEqual(chat.asked, []);
});
