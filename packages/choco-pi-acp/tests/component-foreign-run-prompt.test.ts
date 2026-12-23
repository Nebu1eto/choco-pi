import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { PiAcpSession, type StopReason } from "../src/acp/session.ts";
import {
  PiRpcProcess,
  type PiPromptDisposition,
  type PiRpcExit,
  type PiRpcProcessLike,
} from "../src/pi-rpc/process.ts";
import { decodePiRpcEvent } from "../src/pi-rpc/protocol.ts";
import {
  FakeAgentSideConnection,
  FakePiRpcProcess,
  asAgentConn,
  waitUntil,
} from "./helpers-fakes.ts";

class ExitablePiRpcProcess extends FakePiRpcProcess {
  private exitHandler: ((exit: PiRpcExit) => void) | undefined;

  onExit(handler: (exit: PiRpcExit) => void): () => void {
    this.exitHandler = handler;
    return () => {
      this.exitHandler = undefined;
    };
  }

  crash(): void {
    this.exitHandler?.({ code: 1, signal: null });
  }
}

function newSession(proc: PiRpcProcessLike, conn = new FakeAgentSideConnection()): PiAcpSession {
  return new PiAcpSession({
    sessionId: "foreign-run-" + randomUUID(),
    cwd: process.cwd(),
    mcpServers: [],
    proc,
    conn: asAgentConn(conn),
  });
}

function track(promise: Promise<StopReason>): StopReason[] {
  const settlements: StopReason[] = [];
  void promise.then((reason) => settlements.push(reason));
  return settlements;
}

function drain(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

function sent(proc: FakePiRpcProcess): string[] {
  return proc.prompts.map((prompt) => prompt.message);
}

function holdAborts(proc: FakePiRpcProcess): PromiseWithResolvers<void>[] {
  const answers: PromiseWithResolvers<void>[] = [];
  proc.abort = () => {
    proc.abortCount += 1;
    const answer = Promise.withResolvers<void>();
    answers.push(answer);
    return answer.promise;
  };
  return answers;
}

function shownText(conn: FakeAgentSideConnection): string {
  return conn.updates
    .map(({ update }) =>
      update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
        ? update.content.text
        : "",
    )
    .join("\n");
}

test("prompts sent while Pi runs on its own wait for that run and keep their order", async () => {
  const proc = new FakePiRpcProcess();
  const session = newSession(proc);

  proc.emit({ type: "agent_start" });
  const first = track(session.prompt("one"));
  const second = track(session.prompt("two"));
  await drain();
  assert.deepEqual(sent(proc), []);
  assert.deepEqual([first, second], [[], []]);

  proc.emit({ type: "agent_settled" });
  assert.deepEqual(sent(proc), ["one"]);
  proc.emit({ type: "agent_start" });
  proc.emit({ type: "agent_settled" });
  await drain();
  assert.deepEqual(sent(proc), ["one", "two"]);
  proc.emit({ type: "agent_start" });
  proc.emit({ type: "agent_settled" });
  await drain();
  assert.deepEqual([first, second], [["end_turn"], ["end_turn"]]);
  assert.equal(session.isBusy(), false);
});

test("a queued prompt waits when Pi starts its own run before the finished turn is delivered", async () => {
  const proc = new FakePiRpcProcess();
  const session = newSession(proc);

  const first = track(session.prompt("one"));
  const second = track(session.prompt("two"));
  await drain();
  proc.emit({ type: "agent_start" });
  proc.emit({ type: "agent_settled" });
  proc.emit({ type: "agent_start" });
  await drain();
  assert.deepEqual(first, ["end_turn"]);
  assert.deepEqual(sent(proc), ["one"]);

  proc.emit({ type: "agent_settled" });
  assert.deepEqual(sent(proc), ["one", "two"]);
  await drain();
  proc.emit({ type: "agent_settled" });
  await drain();
  assert.deepEqual(second, ["end_turn"]);
});

test("cancel settles a prompt held behind Pi's own run and never sends it", async () => {
  const proc = new FakePiRpcProcess();
  const session = newSession(proc);

  proc.emit({ type: "agent_start" });
  const held = track(session.prompt("held"));
  await session.cancel();
  await drain();
  assert.deepEqual(held, ["cancelled"]);
  assert.equal(proc.abortCount, 1);

  proc.emit({ type: "agent_settled", aborted: true });
  await drain();
  assert.deepEqual(held, ["cancelled"]);
  assert.deepEqual(sent(proc), []);
  assert.equal(session.isBusy(), false);
});

test("a prompt held after a cancel settles as an error when Pi exits", async () => {
  const proc = new ExitablePiRpcProcess();
  const session = newSession(proc);

  proc.emit({ type: "agent_start" });
  await session.cancel();
  const held = track(session.prompt("held"));
  proc.crash();
  await drain();
  assert.deepEqual(held, ["error"]);
  assert.deepEqual(sent(proc), []);
});

test("an aborted run tells the user that the prompt Pi queued into it was not read", async () => {
  const proc = new FakePiRpcProcess();
  proc.promptResponder = () => Promise.resolve("queued");
  const conn = new FakeAgentSideConnection();
  const session = newSession(proc, conn);

  const turn = track(session.prompt("late"));
  await drain();
  proc.emit({ type: "agent_start" });
  proc.emit({ type: "agent_settled", aborted: true });
  await drain();
  assert.deepEqual(turn, ["end_turn"]);
  assert.match(shownText(conn), /stopped before reading your message/);
});

test("a cancelled prompt that Pi queued is announced only while Pi has not read it", async () => {
  for (const read of [false, true]) {
    const proc = new FakePiRpcProcess();
    const conn = new FakeAgentSideConnection();
    const session = newSession(proc, conn);
    const queue = (followUp: string[]): void => {
      proc.emit(decodePiRpcEvent({ type: "queue_update", steering: [], followUp }));
    };
    proc.promptResponder = () => {
      queue(["other", "late, expanded by Pi"]);
      return Promise.resolve("queued");
    };

    const turn = track(session.prompt("late"));
    await drain();
    queue(read ? [] : ["late, expanded by Pi"]);
    await session.cancel();
    proc.emit({ type: "agent_settled", aborted: true });
    await drain();
    assert.deepEqual(turn, ["cancelled"]);
    assert.equal(shownText(conn).includes("still in Pi's queue"), !read);
  }
});

test("a prompt sent while a refused one is settling starts, and the refusal is shown", async () => {
  const release = Promise.withResolvers<void>();
  const conn = new FakeAgentSideConnection();
  conn.sessionUpdate = (message) => {
    conn.updates.push(message);
    return release.promise;
  };
  const refusal = Promise.withResolvers<PiPromptDisposition>();
  const proc = new FakePiRpcProcess();
  proc.promptResponder = (message) =>
    message === "one" ? refusal.promise : Promise.resolve("started");
  const session = newSession(proc, conn);

  const first = track(session.prompt("one"));
  refusal.reject(new Error("pi prompt failed: compaction is in progress"));
  await drain();
  const second = track(session.prompt("two"));
  release.resolve();
  await drain();
  assert.deepEqual(first, ["error"]);
  assert.deepEqual(sent(proc), ["one", "two"]);
  assert.match(shownText(conn), /pi prompt failed: compaction is in progress/);

  proc.emit({ type: "agent_settled" });
  await drain();
  assert.deepEqual(second, ["end_turn"]);
});

test("a prompt cancelled in Pi's preflight is aborted once when its run starts", async () => {
  const proc = new FakePiRpcProcess();
  proc.acknowledgeImmediately = false;
  const ack = Promise.withResolvers<PiPromptDisposition>();
  proc.promptResponder = (message) =>
    message === "slow" ? ack.promise : Promise.resolve("started");
  const session = newSession(proc);

  const cancelled = track(session.prompt("slow"));
  await session.cancel();
  const next = track(session.prompt("next"));
  ack.resolve("started");
  await drain();
  assert.equal(proc.abortCount, 2, "Pi ignored the first abort because no run was active");
  assert.deepEqual([cancelled, sent(proc)], [[], ["slow"]]);

  proc.emit({ type: "agent_start" });
  proc.emit({ type: "agent_settled", aborted: true });
  await drain();
  assert.deepEqual(cancelled, ["cancelled"]);
  assert.deepEqual(sent(proc), ["slow", "next"]);

  proc.emit({ type: "agent_start" });
  proc.emit({ type: "agent_settled" });
  await drain();
  assert.deepEqual(next, ["end_turn"]);
  assert.equal(proc.abortCount, 2);
});

test("an abort that already reached the cancelled run is not repeated", async () => {
  const proc = new FakePiRpcProcess();
  proc.acknowledgeImmediately = false;
  const ack = Promise.withResolvers<PiPromptDisposition>();
  proc.promptResponder = () => ack.promise;
  const answers = holdAborts(proc);
  const session = newSession(proc);

  const cancelled = track(session.prompt("slow"));
  void session.cancel();
  ack.resolve("started");
  await drain();
  proc.emit({ type: "agent_start" });
  proc.emit({ type: "agent_settled", aborted: true });
  answers[0]?.resolve();
  proc.emit({ type: "agent_start" });
  await drain();
  assert.deepEqual(cancelled, ["cancelled"]);
  assert.equal(proc.abortCount, 1, "a run Pi started afterwards is left alone");
});

test("a cancelled prompt Pi queued into its own run is aborted only once Pi reads it", async () => {
  const proc = new FakePiRpcProcess();
  proc.acknowledgeImmediately = false;
  const ack = Promise.withResolvers<PiPromptDisposition>();
  proc.promptResponder = () => ack.promise;
  const session = newSession(proc);
  const queue = (followUp: string[]): void => {
    proc.emit(decodePiRpcEvent({ type: "queue_update", steering: [], followUp }));
  };

  const cancelled = track(session.prompt("slow"));
  await session.cancel();
  proc.emit({ type: "agent_start" });
  queue(["slow"]);
  ack.resolve("queued");
  await drain();
  queue(["slow", "other"]);
  assert.equal(proc.abortCount, 1);

  queue(["other"]);
  queue([]);
  await drain();
  assert.equal(proc.abortCount, 2);
  proc.emit({ type: "agent_settled", aborted: true });
  await drain();
  assert.deepEqual(cancelled, ["cancelled"]);
});

test("a prompt sent after a cancel waits for the abort answer and the run it ends", async () => {
  for (const outcome of ["answered", "failed"]) {
    const proc = new FakePiRpcProcess();
    const answers = holdAborts(proc);
    const session = newSession(proc);

    const cancel = session.cancel().catch(() => {});
    const plain = track(session.prompt("plain"));
    await drain();
    assert.deepEqual(sent(proc), [], outcome);
    proc.emit({ type: "agent_start" });
    proc.emit({ type: "agent_settled", aborted: true });
    await drain();
    assert.deepEqual(sent(proc), [], outcome);

    if (outcome === "answered") answers[0]?.resolve();
    else answers[0]?.reject(new Error("pi abort failed"));
    await cancel;
    await drain();
    assert.deepEqual(sent(proc), ["plain"], outcome);
    proc.emit({ type: "agent_settled" });
    await drain();
    assert.deepEqual(plain, ["end_turn"], outcome);
  }
});

test("an abort answer that never comes stops holding prompts after a while", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const proc = new FakePiRpcProcess();
  holdAborts(proc);
  const session = newSession(proc);

  void session.cancel();
  void session.prompt("plain");
  t.mock.timers.tick(9_999);
  assert.deepEqual(sent(proc), []);
  t.mock.timers.tick(1);
  assert.deepEqual(sent(proc), ["plain"]);
});

test("a prompt queued behind a refused one still starts, whether or not that one was cancelled", async () => {
  for (const refusal of ["compaction is in progress", "no api key"]) {
    for (const cancelled of [true, false]) {
      const label = refusal + ", cancelled=" + String(cancelled);
      const proc = new FakePiRpcProcess();
      proc.acknowledgeImmediately = false;
      const ack = Promise.withResolvers<PiPromptDisposition>();
      proc.promptResponder = (message) =>
        message === "one" ? ack.promise : Promise.resolve("started");
      const session = newSession(proc);

      const first = session.prompt("one").catch(() => "auth required");
      if (cancelled) await session.cancel();
      const second = track(session.prompt("two"));
      ack.reject(new Error("pi prompt failed: " + refusal));
      const uncancelled = refusal === "no api key" ? "auth required" : "error";
      assert.equal(await first, cancelled ? "cancelled" : uncancelled, label);
      await drain();
      assert.deepEqual([sent(proc), second], [["one", "two"], []], label);

      proc.emit({ type: "agent_settled" });
      await drain();
      assert.deepEqual(second, ["end_turn"], label);
    }
  }
});

test("real Pi RPC frames: a run settling right behind the response hides neither refusal nor abort", async () => {
  const piCommand = fileURLToPath(new URL("./fixtures/settling-stub-pi.ts", import.meta.url));
  const proc = await PiRpcProcess.spawn({ cwd: process.cwd(), piCommand });
  try {
    const conn = new FakeAgentSideConnection();
    const session = newSession(proc, conn);

    const refused = track(session.prompt("refused"));
    await waitUntil(() => refused.length > 0, 5_000);
    assert.deepEqual(refused, ["error"]);
    assert.match(shownText(conn), /pi prompt failed: no room/);

    const queued = track(session.prompt("queued"));
    await waitUntil(() => queued.length > 0, 5_000);
    assert.deepEqual(queued, ["end_turn"]);
    assert.match(shownText(conn), /stopped before reading your message/);
  } finally {
    await proc.shutdown(50);
  }
});
