import type { RuntimeValue } from "../profile/extensions/lib/runtime-values.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { arr, compile, obj, opt, str } from "@earendil-works/pi-schema";
import { hasFunctions, importModuleRecord } from "./helpers/runtime-load.ts";
import { assertValid } from "./helpers/schema-assert.ts";

const packageRoot = resolve("packages/choco-pi-agents-md/src");
const STALE_CONTEXT_MESSAGE = "This extension ctx is stale after session replacement or reload.";
const STATS_EVENT = "choco-pi-agents-md:session-stats";

async function loadSubdir() {
  const subdir = await importModuleRecord(pathToFileURL(resolve(packageRoot, "subdir.ts")).href);
  assert.ok(hasFunctions(subdir, ["registerAgentsMdAutoload"]));
  return subdir;
}

function loadAppendixConstants() {
  return import("../packages/choco-pi-agents-md/src/appendix.ts");
}

interface StubUi {
  notify: (message: string, type?: string) => void;
  notifications: { message: string; type?: string }[];
}

function createStubUi(): StubUi {
  const notifications: { message: string; type?: string }[] = [];
  return {
    notifications,
    notify(message, type) {
      notifications.push({ message, type });
    },
  };
}

function createStubPi() {
  const handlers = new Map<
    string,
    (event: RuntimeValue, ctx: RuntimeValue) => RuntimeValue | Promise<RuntimeValue>
  >();
  return {
    on(event: string, handler: (event: RuntimeValue, ctx: RuntimeValue) => RuntimeValue) {
      handlers.set(event, handler);
    },
    handlers,
  };
}

function makeTmpTree(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "choco-pi-agents-md-"));
}

function writeAgents(dir: string, content: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "AGENTS.md"), content);
}

function readToolResultEvent(filePath: string) {
  return {
    type: "tool_result",
    toolCallId: "1",
    toolName: "read",
    input: { path: filePath },
    content: [{ type: "text", text: "file body" }],
    isError: false,
    details: undefined,
  };
}

async function setup(
  root: string,
  dependencies?: { readFile?: (filePath: string) => Promise<string> },
) {
  const { registerAgentsMdAutoload } = await loadSubdir();
  const pi = createStubPi();
  registerAgentsMdAutoload(pi, dependencies);
  const ui = createStubUi();
  const baseCtx = { cwd: root, hasUI: true, ui };
  void pi.handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, baseCtx);
  return { pi, ui, baseCtx };
}

const toolResultValidator = compile(
  obj({ content: arr(obj({ type: str(), text: opt(str()) }, { open: true })) }, { open: true }),
);

function appendixText(value: RuntimeValue): string | undefined {
  if (!value) return undefined;
  const result = assertValid(toolResultValidator, value, "tool_result patch");
  const block = result.content.findLast(
    (item) => item.type === "text" && item.text?.includes("<subdirectory_agents_context>"),
  );
  return block?.text;
}

function createSeamSignal() {
  let markEntered: (() => void) | undefined;
  const entered = new Promise<void>((resolveEntered) => {
    markEntered = resolveEntered;
  });
  return {
    mark() {
      markEntered?.();
    },
    async wait(message: string, timeoutMs = 5000): Promise<void> {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, rejectTimeout) => {
        timer = setTimeout(() => {
          rejectTimeout(new Error(message));
        }, timeoutMs);
      });
      try {
        await Promise.race([entered, timeout]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

test("injects the AGENTS.md chain root-first, leaf-last, skipping missing levels", async () => {
  const root = makeTmpTree();
  try {
    writeAgents(root, "root guidance");
    writeAgents(path.join(root, "a"), "A guidance");
    writeAgents(path.join(root, "a", "b", "c"), "C guidance");
    const leaf = path.join(root, "a", "b", "c", "leaf.txt");
    fs.writeFileSync(leaf, "leaf content");

    const { pi, baseCtx } = await setup(root);
    const result = await pi.handlers.get("tool_result")?.(readToolResultEvent(leaf), baseCtx);

    const text = appendixText(result);
    assert.ok(text, "expected an injected subdirectory_agents_context block");
    const aIndex = text.indexOf("A guidance");
    const cIndex = text.indexOf("C guidance");
    assert.ok(aIndex >= 0 && cIndex >= 0, "expected both A and C guidance in the appendix");
    assert.ok(aIndex < cIndex, "expected root-most AGENTS.md (a/) before leaf-most (a/b/c/)");
    assert.ok(!text.includes("root guidance"), "session root AGENTS.md must be excluded");
    assert.ok(!text.includes('path="a/b/AGENTS.md"'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("dedups: an already-injected AGENTS.md is not injected again for a later touch in the same chain", async () => {
  const root = makeTmpTree();
  try {
    writeAgents(root, "root guidance");
    writeAgents(path.join(root, "a"), "A guidance");
    writeAgents(path.join(root, "a", "d"), "D guidance");
    const leaf1 = path.join(root, "a", "leaf1.txt");
    const leaf2 = path.join(root, "a", "d", "leaf2.txt");
    fs.writeFileSync(leaf1, "one");
    fs.writeFileSync(leaf2, "two");

    const { pi, baseCtx } = await setup(root);
    const first = await pi.handlers.get("tool_result")?.(readToolResultEvent(leaf1), baseCtx);
    const firstText = appendixText(first);
    assert.ok(firstText?.includes("A guidance"));

    const repeat = await pi.handlers.get("tool_result")?.(readToolResultEvent(leaf1), baseCtx);
    assert.equal(repeat, undefined, "expected no injection on an exact repeat touch");
    const second = await pi.handlers.get("tool_result")?.(readToolResultEvent(leaf2), baseCtx);
    const secondText = appendixText(second);
    assert.ok(secondText, "expected injection for the newly-reached D guidance");
    assert.ok(secondText.includes("D guidance"));
    assert.ok(
      !secondText.includes("A guidance"),
      "A guidance was already injected and must not repeat",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

type StaleTracker = {
  stale: boolean;
  contextAccesses: number;
  piAccesses: number;
  emissions: number;
  statsEmissions: number;
};

function staleTracker(): StaleTracker {
  return { stale: false, contextAccesses: 0, piAccesses: 0, emissions: 0, statsEmissions: 0 };
}

function readUnlessStale<Value>(tracker: StaleTracker, value: () => Value): Value {
  if (tracker.stale) {
    tracker.contextAccesses += 1;
    throw new Error(STALE_CONTEXT_MESSAGE);
  }
  return value();
}

function staleAwareContext(baseCtx: { cwd: string; ui: StubUi }, tracker: StaleTracker) {
  return {
    get cwd() {
      return readUnlessStale(tracker, () => baseCtx.cwd);
    },
    get hasUI() {
      return readUnlessStale(tracker, () => true);
    },
    get ui() {
      return readUnlessStale(tracker, () => baseCtx.ui);
    },
  };
}

function countEventsUntilStale(pi: ReturnType<typeof createStubPi>, tracker: StaleTracker): void {
  Object.defineProperty(pi, "events", {
    configurable: true,
    get() {
      if (tracker.stale) {
        tracker.piAccesses += 1;
        throw new Error(STALE_CONTEXT_MESSAGE);
      }
      return {
        emit: (name: string) =>
          name === STATS_EVENT ? tracker.statsEmissions++ : tracker.emissions++,
      };
    },
  });
}

function deferFirstReadOf(targetPath: string, seam: ReturnType<typeof createSeamSignal>) {
  let resolveDeferredRead: ((content: string) => void) | undefined;
  const deferredRead = new Promise<string>((resolveRead) => {
    resolveDeferredRead = resolveRead;
  });
  const state = { deferred: false };
  return {
    state,
    release(content: string): void {
      resolveDeferredRead?.(content);
    },
    readFile: async (filePath: string): Promise<string> => {
      if (filePath === targetPath && !state.deferred) {
        state.deferred = true;
        seam.mark();
        return deferredRead;
      }
      return fs.promises.readFile(filePath, "utf-8");
    },
  };
}

test("session shutdown invalidates a pending AGENTS.md read before extension replacement", async () => {
  const parent = makeTmpTree();
  try {
    const root = path.join(parent, "project");
    const nested = path.join(root, "a");
    writeAgents(root, "project guidance");
    writeAgents(nested, "nested guidance");
    const leaf = path.join(nested, "leaf.txt");
    fs.writeFileSync(leaf, "leaf");

    const nestedAgentsPath = fs.realpathSync(path.join(nested, "AGENTS.md"));
    const seam = createSeamSignal();
    const read = deferFirstReadOf(nestedAgentsPath, seam);
    const { pi, baseCtx } = await setup(root, { readFile: read.readFile });

    const tracker = staleTracker();
    const oldCtx = staleAwareContext(baseCtx, tracker);
    countEventsUntilStale(pi, tracker);

    const oldResultPromise = pi.handlers
      .get("tool_result")
      ?.call(undefined, readToolResultEvent(leaf), oldCtx);
    assert.ok(oldResultPromise instanceof Promise);
    await seam.wait("the old handler must be paused in the injected read seam");
    assert.equal(
      read.state.deferred,
      true,
      "the old handler must be paused in the injected read seam",
    );

    void pi.handlers.get("session_shutdown")?.(
      { type: "session_shutdown", reason: "reload" },
      baseCtx,
    );
    tracker.stale = true;
    read.release("nested guidance");

    assert.equal(await oldResultPromise, undefined);
    assert.equal(tracker.contextAccesses, 0, "stale ctx must not be accessed after the read");
    assert.equal(tracker.piAccesses, 0, "stale pi must not be accessed after the read");
    assert.equal(tracker.emissions, 0, "the stale handler must not emit lifecycle events");
    assert.equal(
      tracker.statsEmissions,
      1,
      "shutdown flushes session stats once, before the wrapper goes stale",
    );
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

for (const sessionEvent of ["session_start", "session_tree"] as const) {
  test(`${sessionEvent} resets dedup without stale-read contamination`, async () => {
    const parent = makeTmpTree();
    try {
      const root = path.join(parent, "project");
      const nested = path.join(root, "a");
      writeAgents(root, "project guidance");
      writeAgents(nested, "nested guidance");
      const leaf = path.join(nested, "leaf.txt");
      fs.writeFileSync(leaf, "leaf");

      const nestedAgentsPath = fs.realpathSync(path.join(nested, "AGENTS.md"));
      let resolveDeferredRead: ((content: string) => void) | undefined;
      const deferredRead = new Promise<string>((resolveRead) => {
        resolveDeferredRead = resolveRead;
      });
      let deferred = false;
      const seam = createSeamSignal();
      let emissions = 0;
      let statsEmissions = 0;
      const { pi, baseCtx } = await setup(root, {
        readFile: async (filePath) => {
          if (filePath === nestedAgentsPath && !deferred) {
            deferred = true;
            seam.mark();
            return deferredRead;
          }
          return fs.promises.readFile(filePath, "utf-8");
        },
      });
      Object.defineProperty(pi, "events", {
        configurable: true,
        value: { emit: (name: string) => (name === STATS_EVENT ? statsEmissions++ : emissions++) },
      });

      const staleResultPromise = pi.handlers
        .get("tool_result")
        ?.call(undefined, readToolResultEvent(leaf), baseCtx);
      assert.ok(staleResultPromise instanceof Promise);
      await seam.wait("the stale read must pause at the injected seam");
      assert.equal(deferred, true, "the stale read must pause at the injected seam");

      const currentCtx = { cwd: parent, hasUI: true, ui: createStubUi() };
      void pi.handlers.get(sessionEvent)?.({ type: sessionEvent, reason: "new" }, currentCtx);
      resolveDeferredRead?.("nested guidance");
      assert.equal(await staleResultPromise, undefined);
      assert.equal(emissions, 0, "the stale read must not emit lifecycle events");
      assert.equal(
        statsEmissions,
        sessionEvent === "session_start" ? 1 : 0,
        "only a new session flushes the previous session's stats",
      );
      const currentResult = await pi.handlers
        .get("tool_result")
        ?.call(undefined, readToolResultEvent(leaf), currentCtx);
      const currentText = appendixText(currentResult);
      assert.ok(currentText?.includes("project guidance"));
      assert.ok(
        currentText?.includes("nested guidance"),
        "the stale read must not contaminate current-session dedup state",
      );
      assert.equal(emissions, 2, "the current handler must emit for both injected files");
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });
}

test("caps total injected appendix size, dropping the root-most files first", async () => {
  const { MAX_FILE_CHARS, MAX_TOTAL_APPENDIX_CHARS } = await loadAppendixConstants();
  const root = makeTmpTree();
  try {
    writeAgents(root, "root guidance");
    const perFileSize = MAX_FILE_CHARS - 100;
    writeAgents(path.join(root, "l1"), `L1:${"x".repeat(perFileSize)}`);
    writeAgents(path.join(root, "l1", "l2"), `L2:${"y".repeat(perFileSize)}`);
    writeAgents(path.join(root, "l1", "l2", "l3"), `L3:${"z".repeat(perFileSize)}`);
    writeAgents(path.join(root, "l1", "l2", "l3", "l4"), `L4:${"w".repeat(perFileSize)}`);
    assert.ok(
      4 * (perFileSize + 3) > MAX_TOTAL_APPENDIX_CHARS,
      "test fixture must exceed the total cap for this assertion to be meaningful",
    );
    const leaf = path.join(root, "l1", "l2", "l3", "l4", "leaf.txt");
    fs.writeFileSync(leaf, "leaf");

    const { pi, baseCtx } = await setup(root);
    const result = await pi.handlers.get("tool_result")?.(readToolResultEvent(leaf), baseCtx);
    const text = appendixText(result);
    assert.ok(text, "expected an injected appendix");
    assert.ok(
      text.length <= MAX_TOTAL_APPENDIX_CHARS + 2000,
      "appendix should respect the total size cap (plus wrapper markup)",
    );
    assert.ok(
      !text.includes("L1:xxx"),
      "expected the root-most oversized file to be dropped first",
    );
    assert.ok(text.includes("L4:"), "expected the leaf-most oversized file to survive the cap");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
