import assert from "node:assert/strict";
import test from "node:test";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { AgentManager } from "../src/agent-manager.ts";
import {
  cleanupChildSessionOwner,
  CODEX_TRANSPORT_CLEANUP_SYMBOL,
  SHELL_MANAGER_SYMBOL,
} from "../src/child-session-cleanup.ts";
import { publishTerminalResult } from "../src/result-read.ts";
import type { AgentRecord } from "../src/types.ts";
import { createModellessSession, modellessHost, type SdkHost } from "./sdk-fixture.ts";

async function sessionFixture(
  sessionId: string,
  dispose: () => void = () => {},
): Promise<AgentSession> {
  const session = await createModellessSession();
  session.sessionManager.getSessionId = () => sessionId;
  const disposeSession = session.dispose.bind(session);
  session.dispose = () => {
    dispose();
    disposeSession();
  };
  return session;
}

type CleanupFixture =
  | { cleanupOwner?: string | ((ownerId: string) => Promise<void>) }
  | null
  | undefined;

function setCleanupCandidate(symbol: symbol, value: CleanupFixture): () => void {
  const prior = Reflect.getOwnPropertyDescriptor(globalThis, symbol);
  Reflect.set(globalThis, symbol, value);
  return () => {
    if (prior) Reflect.defineProperty(globalThis, symbol, prior);
    else Reflect.deleteProperty(globalThis, symbol);
  };
}

const setShellManager = (value: CleanupFixture) => setCleanupCandidate(SHELL_MANAGER_SYMBOL, value);
const setCodexCleanup = (value: CleanupFixture) =>
  setCleanupCandidate(CODEX_TRANSPORT_CLEANUP_SYMBOL, value);

function addCompletedRecord(manager: AgentManager, session: AgentSession, host: SdkHost): string {
  Object.defineProperty(manager, "startAgent", {
    configurable: true,
    value: (_id: string, record: AgentRecord) => {
      record.status = "completed";
      record.completedAt = Date.now();
      record.session = session;
      publishTerminalResult(record);
      record.promise = Promise.resolve("");
    },
  });
  return manager.spawn(host.pi, host.ctx, "general-purpose", "done", {
    description: "done",
    isBackground: false,
  });
}

test("disposeSettledRecord removes only settled records through the cleanup bridge", async (t) => {
  const host = await modellessHost(t);
  const events: string[] = [];
  const restoreCodex = setCodexCleanup({
    cleanupOwner: (ownerId: string) => {
      events.push(`codex:${ownerId}`);
      return Promise.resolve();
    },
  });
  const manager = new AgentManager();
  try {
    const settledId = addCompletedRecord(
      manager,
      await sessionFixture("child-settled", () => events.push("dispose:settled")),
      host,
    );
    assert.equal(manager.disposeSettledRecord(settledId), true);
    assert.deepEqual(events, ["codex:child-settled", "dispose:settled"]);

    const unsettledSession = await sessionFixture("child-unsettled", () =>
      events.push("dispose:unsettled"),
    );
    Object.defineProperty(manager, "startAgent", {
      configurable: true,
      value: (_id: string, record: AgentRecord) => {
        record.status = "completed";
        record.session = unsettledSession;
        record.promise = new Promise(() => {});
      },
    });
    const unsettledId = manager.spawn(host.pi, host.ctx, "general-purpose", "pending", {
      description: "pending",
      isBackground: false,
    });
    assert.equal(manager.disposeSettledRecord(unsettledId), false);
    assert.equal(manager.disposeSettledRecord("missing"), false);
    assert.deepEqual(events, ["codex:child-settled", "dispose:settled"]);
  } finally {
    manager.dispose();
    restoreCodex();
  }
});

test("cleanup bridge ignores missing and malformed registries", () => {
  const restoreShell = setShellManager(undefined);
  const restoreCodex = setCodexCleanup(undefined);
  let sessionIdReads = 0;
  const session = {
    sessionManager: {
      getSessionId: () => {
        sessionIdReads++;
        return "child-missing";
      },
    },
  };
  try {
    assert.doesNotThrow(() => {
      cleanupChildSessionOwner(session);
    });
    for (const malformed of [null, {}, { cleanupOwner: "not callable" }]) {
      Reflect.set(globalThis, SHELL_MANAGER_SYMBOL, malformed);
      Reflect.set(globalThis, CODEX_TRANSPORT_CLEANUP_SYMBOL, malformed);
      assert.doesNotThrow(() => {
        cleanupChildSessionOwner(session);
      });
    }
    assert.equal(sessionIdReads, 0);
  } finally {
    restoreCodex();
    restoreShell();
  }
});

test("cleanup bridge contains one rejection and still calls the other candidate", async () => {
  const calls: string[] = [];
  const restoreShell = setShellManager({
    cleanupOwner: () => Promise.reject(new Error("cleanup failed")),
  });
  const restoreCodex = setCodexCleanup({
    cleanupOwner: (ownerId: string) => {
      calls.push(ownerId);
      return Promise.resolve();
    },
  });
  try {
    cleanupChildSessionOwner(await sessionFixture("child-rejection"));
    assert.deepEqual(calls, ["child-rejection"]);
    await new Promise<void>((resolve) => setImmediate(resolve));
  } finally {
    restoreCodex();
    restoreShell();
  }
});

test("removeRecord eviction starts both child cleanups before disposing without waiting", async (t) => {
  const host = await modellessHost(t);
  const events: string[] = [];
  const restoreShell = setShellManager({
    cleanupOwner: (ownerId: string) => {
      events.push(`shell:${ownerId}`);
      return new Promise<void>(() => {});
    },
  });
  const restoreCodex = setCodexCleanup({
    cleanupOwner: (ownerId: string) => {
      events.push(`codex:${ownerId}`);
      return Promise.resolve();
    },
  });
  const manager = new AgentManager();
  try {
    addCompletedRecord(
      manager,
      await sessionFixture("child-evicted", () => events.push("dispose")),
      host,
    );
    manager.clearCompleted();
    assert.deepEqual(events, ["shell:child-evicted", "codex:child-evicted", "dispose"]);
  } finally {
    manager.dispose();
    restoreCodex();
    restoreShell();
  }
});

test("whole-manager disposal still invokes Codex cleanup when the shell registry is malformed", async (t) => {
  const host = await modellessHost(t);
  const events: string[] = [];
  const restoreShell = setShellManager({ cleanupOwner: "malformed" });
  const restoreCodex = setCodexCleanup({
    cleanupOwner: (ownerId: string) => {
      events.push(`codex:${ownerId}`);
      return Promise.resolve();
    },
  });
  const manager = new AgentManager();
  try {
    addCompletedRecord(
      manager,
      await sessionFixture("child-manager", () => events.push("dispose")),
      host,
    );
    manager.dispose();
    assert.deepEqual(events, ["codex:child-manager", "dispose"]);
  } finally {
    restoreCodex();
    restoreShell();
  }
});
