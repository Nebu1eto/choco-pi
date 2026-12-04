import assert from "node:assert/strict";
import test from "node:test";
import type {
  CustomEntry,
  ExtensionCommandContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { submitSessionDelivery } from "../profile/extensions/lib/session-communication.ts";
import type { RuntimeValue } from "../profile/extensions/lib/runtime-values.ts";
import type {
  ExecRunner,
  ResolvedReviewConfig,
  ReviewRecord,
  ReviewStore,
} from "../profile/extensions/review/core/types.ts";
import {
  registerReviewExtension,
  type ReviewExtensionDependencies,
} from "../profile/extensions/review/index.ts";
import type { ReviewViewResult } from "../profile/extensions/review/ui/review-view.ts";
import {
  loadFixtureExtension,
  makeExtensionCommandContext,
  makeExtensionUIContext,
  makeReadonlySessionManager,
  plainTheme,
} from "./helpers/host-fixtures.ts";
import { makeMessageEntry, makeUserMessage } from "./test-fixtures.ts";

const STALE_CONTEXT_MESSAGE =
  "This extension ctx is stale after session replacement or reload. Do not use the old owner.";
const root = "/work/lifecycle";
const sessionId = "lifecycle-session";
const patch = [
  "diff --git a/value.ts b/value.ts",
  "--- a/value.ts",
  "+++ b/value.ts",
  "@@ -1 +1 @@",
  "-export const value = 1;",
  "+export const value = 2;",
  "",
].join("\n");
const config: ResolvedReviewConfig = {
  editor: { command: ["true"], mode: "gui" },
  highlight: { enabled: false, maxFileBytes: 512_000, maxDiffLines: 20_000 },
  heuristics: { riskPatterns: [], collapsePatterns: [] },
};

interface Deferred<Value> {
  promise: Promise<Value>;
  resolve(value: Value): void;
  reject(error: Error): void;
}

function deferred<Value>(): Deferred<Value> {
  let resolve!: (value: Value) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<Value>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

const TREE_1 = "1".repeat(40);
const TREE_2 = "2".repeat(40);

function checkpointEntries(): SessionEntry[] {
  const checkpoint = (id: string, turnIndex: number, tree: string): CustomEntry => ({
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
      turnIndex,
      label: `Turn ${turnIndex}`,
    },
  });
  const user = (id: string) =>
    makeMessageEntry(makeUserMessage({ content: id, timestamp: 1 }), {
      id,
      timestamp: "2026-01-01T00:00:00.000Z",
    });
  return [
    checkpoint("checkpoint-1", 1, TREE_1),
    user("user-1"),
    checkpoint("checkpoint-2", 2, TREE_2),
    user("user-2"),
  ];
}

function context(waitForIdle: () => Promise<void> = () => Promise.resolve(undefined)) {
  let stale = false;
  let accesses = 0;
  const notifications: string[] = [];
  const widgets: Array<string | undefined> = [];
  const read = <Value>(value: Value): Value => {
    accesses += 1;
    if (stale) throw new Error(STALE_CONTEXT_MESSAGE);
    return value;
  };
  const ui = makeExtensionUIContext({
    theme: plainTheme(),
    notify: (message) => {
      notifications.push(message);
    },
    setWidget: (_key, content) => {
      widgets.push(Array.isArray(content) ? content[0] : undefined);
    },
  });
  const sessionManager = makeReadonlySessionManager({
    getSessionId: () => sessionId,
    getBranch: () => checkpointEntries(),
  });
  const host = makeExtensionCommandContext();
  const fixture: ExtensionCommandContext = {
    ...host,
    get cwd() {
      return read(root);
    },
    get mode() {
      return read("tui" as const);
    },
    get hasUI() {
      return read(true);
    },
    get ui() {
      return read(ui);
    },
    get sessionManager() {
      return read(sessionManager);
    },
    get waitForIdle() {
      return read(waitForIdle);
    },
    get model() {
      read(undefined);
      return undefined;
    },
    get thinkingLevel() {
      read(undefined);
      return undefined;
    },
    get modelRegistry() {
      return read(host.modelRegistry);
    },
  };
  return {
    ctx: fixture,
    notifications,
    widgets,
    markStale() {
      stale = true;
    },
    accessCount() {
      return accesses;
    },
  };
}

function promised<T>(work: () => T): Promise<T> {
  return new Promise((resolve) => {
    resolve(work());
  });
}

function runner(): ExecRunner {
  return (_command, args) =>
    promised(() => {
      if (args.includes("--show-toplevel")) return { stdout: `${root}\n`, stderr: "", code: 0 };
      if (args.includes("diff-tree")) return { stdout: "", stderr: "", code: 0 };
      if (args.includes("diff")) return { stdout: patch, stderr: "", code: 0 };
      throw new Error(`Unexpected runner arguments: ${args.join(" ")}`);
    });
}

function store(): ReviewStore {
  return {
    load: () => Promise.resolve(undefined),
    save: () => Promise.resolve(undefined),
    list: () => Promise.resolve([]),
  };
}

async function activate(dependencies: Partial<ReviewExtensionDependencies> = {}) {
  const appended: RuntimeValue[] = [];
  const fixture = await loadFixtureExtension(
    (pi) => {
      registerReviewExtension(pi, {
        runner: runner(),
        store: store(),
        loadConfig: () => Promise.resolve(config),
        openView: () => Promise.resolve(undefined),
        now: () => "2026-01-01T00:00:00.000Z",
        ...dependencies,
      });
    },
    {
      appendEntry: (_type: string, value?: RuntimeValue) => {
        appended.push(value);
      },
    },
  );
  const [command] = fixture.extension.commands.values();
  assert.ok(command);
  const dispatch = (event: string, ctx: ExtensionCommandContext): void => {
    for (const handler of fixture.handlers(event)) void handler({ type: event }, ctx);
  };
  return { command, dispatch, appended };
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

test("reload during awaited review work rejects the old context and UI owner", async () => {
  const idle = deferred<void>();
  let views = 0;
  const extension = await activate({
    openView: () => {
      views += 1;
      return Promise.resolve(undefined);
    },
  });
  const oldOwner = context(() => idle.promise);
  const pending = extension.command.handler("session", oldOwner.ctx);
  await settle();

  extension.dispatch("session_start", context().ctx);
  oldOwner.markStale();
  const before = oldOwner.accessCount();
  idle.resolve();

  await pending;
  assert.equal(oldOwner.accessCount(), before);
  assert.equal(views, 0);
  assert.deepEqual(oldOwner.widgets, []);
  assert.deepEqual(oldOwner.notifications, []);
});

test("session shutdown contains canonical stale rejection but propagates unrelated failure", async (t) => {
  for (const [name, error, contained] of [
    ["canonical", new Error(STALE_CONTEXT_MESSAGE), true],
    ["unrelated", new Error("repository lookup failed"), false],
  ] as const) {
    await t.test(name, async () => {
      const lookup = deferred<{ stdout: string; stderr: string; code: number }>();
      const extension = await activate({ runner: () => Promise.resolve(lookup.promise) });
      const oldOwner = context();
      const pending = extension.command.handler("session", oldOwner.ctx);
      await settle();
      extension.dispatch("session_shutdown", context().ctx);
      oldOwner.markStale();
      const before = oldOwner.accessCount();
      lookup.reject(error);
      if (contained) await assert.doesNotReject(pending);
      else await assert.rejects(pending, (failure) => failure === error);
      assert.equal(oldOwner.accessCount(), before);
    });
  }
});

test("review cancellation before completion is ignored; completion before shutdown persists once", async (t) => {
  await t.test("cancelled by owner replacement", async () => {
    const view = deferred<ReviewViewResult | undefined>();
    const entered = deferred<void>();
    const extension = await activate({
      openView: () => {
        entered.resolve();
        return view.promise;
      },
    });
    const oldOwner = context();
    const pending = extension.command.handler("session turn 1", oldOwner.ctx);
    await entered.promise;
    extension.dispatch("session_start", context().ctx);
    oldOwner.markStale();
    const before = oldOwner.accessCount();
    view.resolve(undefined);
    await pending;
    assert.equal(oldOwner.accessCount(), before);
    assert.equal(extension.appended.length, 0);
  });

  await t.test("completed before shutdown", async () => {
    let resultRecord: ReviewRecord | undefined;
    const extension = await activate({
      openView: (options) => {
        resultRecord = options.record;
        return Promise.resolve({ action: "save", record: options.record });
      },
    });
    const owner = context();
    await extension.command.handler("session turn 1", owner.ctx);
    assert.ok(resultRecord);
    assert.equal(extension.appended.length, 1);
    extension.dispatch("session_shutdown", context().ctx);
    assert.equal(extension.appended.length, 1);
  });
});

test("accepted asynchronous delivery survives rejection and does not block the next delivery", async () => {
  const first = deferred<void>();
  const errors: RuntimeValue[] = [];
  const tracker = {
    deliveries: new Set<Promise<void>>(),
    onError: (error: RuntimeValue) => errors.push(error),
  };
  let starts = 0;
  submitSessionDelivery(tracker, () => {
    starts += 1;
    return first.promise;
  });
  assert.equal(starts, 1);

  first.reject(new Error("receiver rejected after acceptance"));
  await Promise.resolve();
  submitSessionDelivery(tracker, () => {
    starts += 1;
    return Promise.resolve();
  });
  await Promise.resolve();
  assert.equal(starts, 2);
  assert.equal(errors.length, 1);
});
