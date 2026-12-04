import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { isString } from "@choco-pi/shared/runtime-values";
import { createHookWatchers } from "../src/index.ts";
import type { HookSource, MergedHookResult } from "../src/index.ts";
import type { RuntimeValue } from "../src/validation.ts";
import { createHostFixtures } from "./host-fixtures.ts";

const STALE_CONTEXT_MESSAGE =
  "This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload(). For newSession, fork, and switchSession, move post-replacement work into withSession and use the ctx passed to withSession. For reload, do not use the old ctx after await ctx.reload().";

interface PendingDispatch {
  event: string;
  promise: Promise<MergedHookResult>;
  resolve(result: MergedHookResult): void;
  reject(error: Error): void;
}

interface WatchCapture {
  callbacks: Map<string, fs.WatchListener<string>>;
  closed: Promise<void>[];
}

const host = createHostFixtures();

function captureWatchCallbacks(t: TestContext): WatchCapture {
  const realWatch = fs.watch.bind(fs);
  const capture: WatchCapture = { callbacks: new Map(), closed: [] };
  t.mock.method(
    fs,
    "watch",
    (filename: fs.PathLike, options: fs.WatchOptions, listener: fs.WatchListener<string>) => {
      capture.callbacks.set(path.resolve(String(filename)), listener);
      const realWatcher = realWatch(filename, options, () => undefined);
      capture.closed.push(
        new Promise((resolve) => {
          realWatcher.once("close", resolve);
        }),
      );
      return realWatcher;
    },
  );
  return capture;
}

function pendingDispatch(event: string): PendingDispatch {
  let resolve!: (result: MergedHookResult) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<MergedHookResult>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { event, promise, resolve, reject };
}

async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for watcher callback");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function emptyResult(): MergedHookResult {
  return {
    invocations: [],
    blocked: false,
    continue: true,
    systemMessages: [],
    terminalSequences: [],
    additionalContext: [],
    exitTwoStderr: [],
  };
}

test("FileChanged and ConfigChange fire from actual filesystem changes", async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "hook-watch-"));
  fs.mkdirSync(path.join(cwd, ".claude"));
  fs.writeFileSync(path.join(cwd, ".env"), "A=0\n");
  fs.writeFileSync(path.join(cwd, ".claude", "settings.json"), '{"initial":true}\n');
  t.after(() => {
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  const source: HookSource = {
    id: "project",
    kind: "project",
    hooks: { FileChanged: [{ matcher: ".env", hooks: [] }] },
  };
  const events: string[] = [];
  const ctx = host.makeContext({ hasUI: false, ui: host.makeUi({ notify() {} }) });
  const watcher = createHookWatchers({
    cwd,
    ctx,
    sources: [source],
    dispatch: (event) => {
      events.push(event);
      return Promise.resolve(emptyResult());
    },
    onAllowedConfigChange: () => undefined,
  });
  t.after(() => {
    watcher.dispose();
  });
  let revision = 0;
  await waitFor(() => {
    if (events.includes("FileChanged") && events.includes("ConfigChange")) return true;
    revision += 1;
    fs.writeFileSync(path.join(cwd, ".env"), `A=${revision}\n`);
    fs.writeFileSync(
      path.join(cwd, ".claude", "settings.json"),
      `${JSON.stringify({ revision })}\n`,
    );
    return false;
  });
  assert.ok(events.includes("FileChanged"));
  assert.ok(events.includes("ConfigChange"));
});

test("disposed watcher drops ConfigChange and FileChanged continuations", async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "hook-watch-dispose-"));
  fs.mkdirSync(path.join(cwd, ".claude"));
  t.after(() => {
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  const { callbacks, closed: watcherClosed } = captureWatchCallbacks(t);
  const source: HookSource = {
    id: "project",
    kind: "project",
    hooks: { FileChanged: [{ matcher: ".env", hooks: [] }] },
  };
  const pending: PendingDispatch[] = [];
  let stale = false;
  let contextAccesses = 0;
  let reloads = 0;
  const ctx = host.makeContext({
    get hasUI() {
      contextAccesses += 1;
      if (stale) throw new Error(STALE_CONTEXT_MESSAGE);
      return true;
    },
    get ui() {
      contextAccesses += 1;
      if (stale) throw new Error(STALE_CONTEXT_MESSAGE);
      return host.makeUi({ notify() {} });
    },
  });
  const watcher = createHookWatchers({
    cwd,
    ctx,
    sources: [source],
    dispatch: (event) => {
      const held = pendingDispatch(event);
      pending.push(held);
      return held.promise;
    },
    onAllowedConfigChange: () => {
      reloads += 1;
    },
  });
  t.after(() => {
    watcher.dispose();
  });

  const onProjectChange = callbacks.get(path.resolve(cwd));
  assert.ok(onProjectChange);
  onProjectChange("change", ".env");
  onProjectChange("change", path.join(".claude", "settings.json"));
  assert.deepEqual(
    pending.map(({ event }) => event),
    ["FileChanged", "ConfigChange"],
  );

  watcher.dispose();
  await Promise.all(watcherClosed);
  stale = true;
  const unhandled: RuntimeValue[] = [];
  const onUnhandled = (reason: RuntimeValue) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  for (const held of pending) {
    held.resolve({
      ...emptyResult(),
      systemMessages: ["must not notify"],
      watchPaths: [path.join(cwd, "ignored")],
    });
  }
  await Promise.all(pending.map(({ promise }) => promise));
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(contextAccesses, 0);
  assert.equal(reloads, 0);
  assert.deepEqual(unhandled, []);
});

test("disposed watcher handles the canonical stale-context rejection", async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "hook-watch-stale-"));
  t.after(() => {
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  const pending: PendingDispatch[] = [];
  const watcher = createHookWatchers({
    cwd,
    ctx: host.makeContext({ hasUI: false, ui: host.makeUi({ notify() {} }) }),
    sources: [
      { id: "project", kind: "project", hooks: { FileChanged: [{ matcher: ".env", hooks: [] }] } },
    ],
    dispatch: (event) => {
      const held = pendingDispatch(event);
      pending.push(held);
      return held.promise;
    },
    onAllowedConfigChange: () => undefined,
  });
  t.after(() => {
    watcher.dispose();
  });
  let revision = 0;
  await waitFor(() => {
    if (pending.some(({ event }) => event === "FileChanged")) return true;
    revision += 1;
    fs.writeFileSync(path.join(cwd, ".env"), `A=${revision}\n`);
    return false;
  });
  watcher.dispose();

  const unhandled: RuntimeValue[] = [];
  const onUnhandled = (reason: RuntimeValue) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  for (const held of pending) held.reject(new Error(STALE_CONTEXT_MESSAGE));
  await Promise.all(pending.map(({ promise }) => promise.catch(() => emptyResult())));
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.deepEqual(unhandled, []);
});

test("rename events report add or unlink in arrival order and stop after dispose", async (t) => {
  const cwd = await fs.promises.mkdtemp(path.join(os.tmpdir(), "hook-watch-rename-"));
  t.after(() => fs.promises.rm(cwd, { recursive: true, force: true }));
  await fs.promises.writeFile(path.join(cwd, ".env"), "A=1\n");
  const { callbacks } = captureWatchCallbacks(t);
  const reported: string[] = [];
  const watcher = createHookWatchers({
    cwd,
    ctx: host.makeContext({ hasUI: false, ui: host.makeUi({ notify() {} }) }),
    sources: [
      {
        id: "project",
        kind: "project",
        hooks: { FileChanged: [{ matcher: ".env|gone.env", hooks: [] }] },
      },
    ],
    dispatch: (_event, _ctx, extra) => {
      const change = extra?.event;
      reported.push(isString(change) ? change : "?");
      return Promise.resolve(emptyResult());
    },
    onAllowedConfigChange: () => undefined,
  });
  t.after(() => {
    watcher.dispose();
  });
  const onProjectChange = callbacks.get(path.resolve(cwd));
  assert.ok(onProjectChange);
  onProjectChange("rename", ".env");
  onProjectChange("change", ".env");
  onProjectChange("rename", "gone.env");
  await waitFor(() => reported.length === 3);
  assert.deepEqual(reported, ["add", "change", "unlink"]);

  onProjectChange("rename", ".env");
  watcher.dispose();
  await new Promise<void>((resolve) => setTimeout(resolve, 50));
  assert.equal(reported.length, 3, "a classification that finishes after dispose is dropped");
});

test("a dynamic watch path under a non-directory parent is skipped instead of throwing", async (t) => {
  const cwd = await fs.promises.mkdtemp(path.join(os.tmpdir(), "hook-watch-notdir-"));
  t.after(() => fs.promises.rm(cwd, { recursive: true, force: true }));
  const watcher = createHookWatchers({
    cwd,
    ctx: host.makeContext({ hasUI: false, ui: host.makeUi({ notify() {} }) }),
    sources: [],
    dispatch: () => Promise.resolve(emptyResult()),
    onAllowedConfigChange: () => undefined,
  });
  t.after(() => {
    watcher.dispose();
  });
  assert.doesNotThrow(() => {
    watcher.replaceDynamicPaths(["/dev/null/subdir/watchme"]);
  });
});
