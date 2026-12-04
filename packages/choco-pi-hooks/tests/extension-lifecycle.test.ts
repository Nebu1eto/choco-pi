import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { cleanupSessionResources } from "@earendil-works/pi-ai";
import type { EventBus, Extension, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import chocoPiHooks from "../src/extension.ts";
import { createHostFixtures, loadTestExtension } from "./host-fixtures.ts";

type EventHandler = (data: RuntimeValue) => RuntimeValue;

interface ActivatedHooks {
  extensionHandlers: Extension["handlers"];
  eventHandlers: Map<string, EventHandler[]>;
}

interface ProducerCounter {
  active: number;
}

const host = createHostFixtures();

function recordingEventBus(eventHandlers: Map<string, EventHandler[]>): EventBus {
  return {
    on(channel: string, handler: EventHandler) {
      const registered = eventHandlers.get(channel) ?? [];
      registered.push(handler);
      eventHandlers.set(channel, registered);
      return () => {};
    },
    emit() {},
  };
}

function countingEventBus(counter: ProducerCounter): EventBus {
  return {
    on() {
      counter.active += 1;
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        counter.active -= 1;
      };
    },
    emit() {},
  };
}

async function loadHooks(eventBus: EventBus): Promise<Extension["handlers"]> {
  const { extension } = await loadTestExtension(chocoPiHooks, { events: eventBus });
  return extension.handlers;
}

async function activateHooks(): Promise<ActivatedHooks> {
  const eventHandlers = new Map<string, EventHandler[]>();
  const extensionHandlers = await loadHooks(recordingEventBus(eventHandlers));
  return { extensionHandlers, eventHandlers };
}

function lifecycleContext(cwd: string | Error = process.cwd()): ExtensionContext {
  return host.makeContext({
    get cwd() {
      if (cwd instanceof Error) throw cwd;
      return cwd;
    },
    mode: "json",
    thinkingLevel: "off",
  });
}

function setSupplementalContext(handlers: Extension["handlers"], ctx: ExtensionContext): void {
  const settled = handlers.get("agent_settled")?.[0];
  assert.ok(settled);
  void settled({}, ctx);
}

test("session shutdown synchronously disposes producers and snapshots context", async () => {
  const producers: ProducerCounter = { active: 0 };
  const extensionHandlers = await loadHooks(countingEventBus(producers));
  assert.ok(producers.active > 0);
  const shutdown = extensionHandlers.get("session_shutdown")?.[0];
  assert.ok(shutdown);

  let stale = false;
  const snapshot = <Value>(value: Value): Value => {
    if (stale) throw new Error("stale getter was touched");
    return value;
  };
  const ctx = host.makeContext({
    get cwd() {
      return snapshot(process.cwd());
    },
    get mode() {
      return snapshot("json" as const);
    },
    get thinkingLevel() {
      return snapshot("off" as const);
    },
  });
  const completion = Promise.resolve(shutdown({ reason: "other" }, ctx));

  assert.equal(producers.active, 0);
  stale = true;
  await completion;
});

test("SDK session cleanup disposes listeners and invalidates a pending session start", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "choco-pi-hooks-cleanup-"));
  const producers: ProducerCounter = { active: 0 };
  try {
    const extensionHandlers = await loadHooks(countingEventBus(producers));
    const start = extensionHandlers.get("session_start")?.[0];
    assert.ok(start);
    const sessionId = `hooks-cleanup-${crypto.randomUUID()}`;
    const ctx = host.makeContext({
      cwd,
      mode: "json",
      thinkingLevel: "off",
      model: undefined,
      isProjectTrusted: () => true,
      sessionManager: host.makeSessionManager({
        getSessionId: () => sessionId,
        getSessionFile: () => undefined,
        getSessionName: () => undefined,
      }),
    });
    const startCompletion = Promise.resolve(start({ reason: "startup" }, ctx));

    cleanupSessionResources(sessionId);
    assert.equal(producers.active, 0);
    await startCompletion;
    assert.equal(producers.active, 0);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("repo-root completion runs once across context replacement, stale cancellation, and failure", async () => {
  const { extensionHandlers, eventHandlers } = await activateHooks();
  const registerRoot = eventHandlers.get("choco-pi-hooks:register-repo-root")?.[0];
  assert.ok(registerRoot);

  const oldContext = lifecycleContext();
  setSupplementalContext(extensionHandlers, oldContext);
  let changedDone = 0;
  const changedCompletion = Promise.resolve(
    registerRoot({ directory: "/tmp/repo", done: () => (changedDone += 1) }),
  );
  setSupplementalContext(extensionHandlers, lifecycleContext());
  await changedCompletion;
  assert.equal(changedDone, 1);

  const stale = new Error("This extension ctx is stale after session replacement or reload.");
  setSupplementalContext(extensionHandlers, lifecycleContext(stale));
  let staleDone = 0;
  await Promise.resolve(registerRoot({ directory: "/tmp/repo", done: () => (staleDone += 1) }));
  assert.equal(staleDone, 1);

  const failure = new Error("unrelated dispatch failure");
  setSupplementalContext(extensionHandlers, lifecycleContext(failure));
  let failedDone = 0;
  await assert.rejects(
    Promise.resolve(registerRoot({ directory: "/tmp/repo", done: () => (failedDone += 1) })),
    (error) => error === failure,
  );
  assert.equal(failedDone, 1);
});

test("claimed worktree removal completes once across success, stale cancellation, and failure", async () => {
  const { extensionHandlers, eventHandlers } = await activateHooks();
  const removeWorktree = eventHandlers.get("subagents:worktree-remove")?.[0];
  assert.ok(removeWorktree);

  for (const [name, dispatchError] of [
    ["success", undefined],
    ["stale", new Error("This extension ctx is stale after session replacement or reload.")],
    ["failure", new Error("unrelated dispatch failure")],
  ] as const) {
    setSupplementalContext(extensionHandlers, lifecycleContext(dispatchError));
    let claims = 0;
    let completions = 0;
    const completion = Promise.resolve(
      removeWorktree({
        path: "/tmp/worktree",
        claim: () => (claims += 1),
        done: () => (completions += 1),
      }),
    );
    if (name === "failure") await assert.rejects(completion, (error) => error === dispatchError);
    else await completion;
    assert.equal(claims, 1, name);
    assert.equal(completions, 1, name);
  }
});
