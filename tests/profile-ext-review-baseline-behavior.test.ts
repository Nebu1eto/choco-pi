import assert from "node:assert/strict";
import test from "node:test";
import type {
  CustomEntry,
  ExtensionCommandContext,
  SessionEntry,
  SessionMessageEntry,
} from "@earendil-works/pi-coding-agent";
import type {
  ExecRunner,
  ResolvedReviewConfig,
  ReviewStore,
} from "../profile/extensions/review/core/types.ts";
import {
  registerReviewExtension,
  type ReviewExtensionDependencies,
} from "../profile/extensions/review/index.ts";
import { StubTheme } from "./review-safety-fakes.ts";
import {
  loadFixtureExtension,
  makeExtensionCommandContext,
  makeExtensionUIContext,
  makeReadonlySessionManager,
} from "./helpers/host-fixtures.ts";

const ROOT = "/work/repository";
const HEAD_ID = "a".repeat(40);
const BASE_ID = "b".repeat(40);
const FIRST_TREE = "1".repeat(40);
const SECOND_TREE = "2".repeat(40);

const CONFIG: ResolvedReviewConfig = {
  editor: { command: ["true"], mode: "gui" },
  highlight: { enabled: false, maxFileBytes: 512_000, maxDiffLines: 20_000 },
  heuristics: { riskPatterns: [], collapsePatterns: [] },
};

const PATCH = [
  "diff --git a/src/value.ts b/src/value.ts",
  "--- a/src/value.ts",
  "+++ b/src/value.ts",
  "@@ -1 +1 @@",
  "-export const value = 1;",
  "+export const value = 2;",
  "",
].join("\n");

function gitAnswer(args: readonly string[]): string {
  if (args.includes("--show-toplevel")) return `${ROOT}\n`;
  if (args.includes("symbolic-ref")) return "feature\n";
  if (args.includes("merge-base")) return `${BASE_ID}\n`;
  if (args.includes("--verify")) return "head-sha\n";
  if (args.includes("status")) return `# branch.oid ${HEAD_ID}\0# branch.head feature\0`;
  if (args.includes("diff-index") || args.includes("diff-tree")) return "";
  if (args.includes("diff")) return PATCH;
  throw new Error(`Unexpected git invocation: ${args.join(" ")}`);
}

const runner: ExecRunner = (_command, args) =>
  Promise.resolve().then(() => ({ stdout: gitAnswer(args), stderr: "", code: 0 }));

const store: ReviewStore = {
  load: () => Promise.resolve(undefined),
  save: () => Promise.resolve(undefined),
  list: () => Promise.resolve([]),
};

function checkpointEntry(id: string, tree: string): CustomEntry {
  return {
    type: "custom",
    id,
    parentId: null,
    timestamp: "2026-01-01T00:00:00.000Z",
    customType: "choco-pi:file-checkpoint",
    data: {
      version: 1,
      ref: `refs/choco-pi/checkpoints/${id}`,
      indexTree: tree,
      worktreeTree: tree,
      timestamp: "2026-01-01T00:00:00.000Z",
      turnIndex: 0,
      label: "Turn 0",
    },
  };
}

function userEntry(id: string, text: string): SessionMessageEntry {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: "2026-01-01T00:00:00.000Z",
    message: { role: "user", content: text, timestamp: 0 },
  };
}

const ENTRIES: SessionEntry[] = [
  checkpointEntry("checkpoint-1", FIRST_TREE),
  userEntry("user-1", "First turn"),
  checkpointEntry("checkpoint-2", SECOND_TREE),
  userEntry("user-2", "Second turn"),
];

function commandContext(): ExtensionCommandContext {
  return makeExtensionCommandContext({
    cwd: ROOT,
    mode: "tui",
    hasUI: true,
    sessionManager: makeReadonlySessionManager({
      getSessionId: () => "session-1",
      getBranch: () => ENTRIES,
      getEntries: () => ENTRIES,
    }),
    ui: makeExtensionUIContext({ theme: new StubTheme() }),
    waitForIdle: () => Promise.resolve(undefined),
  });
}

function afterMicrotasks(depth: number, run: () => void): void {
  queueMicrotask(
    depth === 0
      ? run
      : () => {
          afterMicrotasks(depth - 1, run);
        },
  );
}

type ShutdownRun = { opened: boolean; openedAfterShutdown: boolean };

async function reviewWithShutdownAfter(depth: number): Promise<ShutdownRun> {
  const run: ShutdownRun = { opened: false, openedAfterShutdown: false };
  let shutDown = false;
  const dependencies = {
    runner,
    store,
    loadConfig: () => Promise.resolve(CONFIG),
    openView: () => {
      run.opened = true;
      run.openedAfterShutdown ||= shutDown;
      return Promise.resolve(undefined);
    },
    now: () => "2026-01-03T00:00:00.000Z",
    stopRecordCleanup: () => undefined,
  } satisfies ReviewExtensionDependencies;
  const extension = await loadFixtureExtension((pi) => {
    registerReviewExtension(pi, dependencies);
  });
  const command = extension.command("review-assist");
  const ctx = commandContext();
  afterMicrotasks(depth, () => {
    shutDown = true;
    for (const handler of extension.handlers("session_shutdown")) {
      void handler({ type: "session_shutdown", reason: "quit" }, ctx);
    }
  });
  await command.handler("session", ctx);
  return run;
}

test("a session review shut down at any point before its view opens never opens the view", async () => {
  let openedBeforeShutdown = 0;
  for (let depth = 0; depth < 400; depth += 1) {
    const run = await reviewWithShutdownAfter(depth);
    assert.equal(run.openedAfterShutdown, false, `shutdown after ${depth} microtasks`);
    if (run.opened) openedBeforeShutdown += 1;
  }
  assert.ok(openedBeforeShutdown > 0, "late shutdowns land after the view opened");
});
