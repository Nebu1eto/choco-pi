import assert from "node:assert/strict";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { CodeModeDelegateRuntime } from "../src/tools/code-mode/delegate-runtime.ts";
import { CodeModeHostClient } from "../src/tools/code-mode/host-client.ts";
import type { CodemodeStoreEntryData } from "../src/tools/code-mode/session-store.ts";
import type { RuntimeResponse } from "../src/tools/code-mode/types.ts";

type Scenario =
  | "result"
  | "yield"
  | "silent"
  | "duplicate-ending"
  | "result-between-missing"
  | "missing-first"
  | "missing-last";

const FAKE_HOST = join(import.meta.dirname, "parked-wait-host.ts");
const STORED = [{ set: { k: 1 }, delete: [] }];

async function startCell(t: TestContext, scenario: Scenario) {
  const directory = await mkdtemp(join(tmpdir(), "choco-pi-parked-wait-"));
  const binary = join(directory, scenario);
  await symlink(FAKE_HOST, binary);
  const client = new CodeModeHostClient({ binary, tools: [] });
  t.after(async () => {
    await client.shutdown();
    await rm(directory, { recursive: true, force: true });
  });
  const commits: CodemodeStoreEntryData[] = [];
  const context = {
    cwd: directory,
    commitStoreEntries: (delta: CodemodeStoreEntryData) => {
      commits.push(delta);
    },
  };
  const started = await client.execute("work()", context);
  assert.equal(started.kind, "yielded");
  return {
    client,
    commits,
    wait: (signal?: AbortSignal) => client.wait("1", 10_000, context, signal),
    terminate: (signal?: AbortSignal) => client.terminate("1", context, signal),
  };
}

async function abortOnceSent(
  operation: (signal: AbortSignal) => Promise<RuntimeResponse>,
  others: () => Promise<RuntimeResponse>[] = () => [],
): Promise<RuntimeResponse[]> {
  const controller = new AbortController();
  const aborted = operation(controller.signal);
  const answers = Promise.all(others());
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await assert.rejects(aborted, { name: "AbortError" });
  return answers;
}

function texts(response: RuntimeResponse | undefined): Array<string | undefined> {
  return (response?.contentItems ?? []).map((item) => item.text);
}

test("a result that crosses an aborted wait reaches the next wait once and commits its store once", async (t) => {
  const { commits, wait } = await startCell(t, "result");
  await abortOnceSent(wait);
  assert.deepEqual(texts(await wait()), ["RESULT"]);
  assert.deepEqual(commits, STORED);
  assert.equal((await wait()).missingCell, true);
  assert.deepEqual(commits, STORED);
});

test("a wait and a terminate that arrive together share one parked result without repeating it", async (t) => {
  const { commits, wait, terminate } = await startCell(t, "result");
  await abortOnceSent(wait);
  const responses = await Promise.all([wait(), terminate()]);
  assert.deepEqual(responses.flatMap(texts), ["RESULT"]);
  assert.equal(responses.filter((response) => response.missingCell === true).length, 1);
  assert.deepEqual(commits, STORED);
});

test("terminate still ends a cell whose parked response was only a yield", async (t) => {
  const { commits, wait, terminate } = await startCell(t, "yield");
  await abortOnceSent(wait);
  const ended = await terminate();
  assert.equal(ended.kind, "terminated");
  assert.deepEqual(texts(ended), ["partial", "rest"]);
  assert.equal((await wait()).missingCell, true);
  assert.deepEqual(commits, []);
});

test("an operation held behind an unanswered wait stays abortable and ends with the host", async (t) => {
  const { client, wait, terminate } = await startCell(t, "silent");
  await abortOnceSent(wait);
  await abortOnceSent(terminate);
  const rejected = assert.rejects(wait(), /Code-mode host/);
  await client.shutdown();
  await rejected;
});

test("a wait settles whichever microtask its signal aborts in", { timeout: 10_000 }, async (t) => {
  const { wait } = await startCell(t, "result");
  await abortOnceSent(wait);
  assert.deepEqual(texts(await wait()), ["RESULT"]);
  for (let depth = 0; depth <= 12; depth += 1) {
    const controller = new AbortController();
    const rejected = assert.rejects(wait(controller.signal), { name: "AbortError" });
    for (let step = 0; step < depth; step += 1) await Promise.resolve();
    controller.abort();
    const settled = await Promise.race([rejected.then(() => true), delay(500, false)]);
    assert.equal(settled, true, `never settled when aborted after ${depth} microtasks`);
  }
});

test("an ending already delivered by terminate is not repeated by the aborted wait", async (t) => {
  const { wait, terminate } = await startCell(t, "duplicate-ending");
  const [ended] = await abortOnceSent(wait, () => [terminate()]);
  assert.deepEqual(texts(ended), ["rest"]);
  assert.equal((await wait()).missingCell, true);
});

test("missing answers around an aborted wait's result keep its store and notifications", async (t) => {
  const { commits, wait, terminate } = await startCell(t, "result-between-missing");
  const [terminated, waited] = await abortOnceSent(wait, () => [terminate(), wait()]);
  assert.equal(terminated?.missingCell, true);
  assert.deepEqual(texts(waited), ["noted", "RESULT"]);
  assert.deepEqual(commits, STORED);
});

for (const scenario of ["missing-first", "missing-last"] as const) {
  test(`a terminate that finds the cell gone keeps the store of a wait in flight (${scenario})`, async (t) => {
    const { commits, wait, terminate } = await startCell(t, scenario);
    const [waited, terminated] = await Promise.all([wait(), terminate()]);
    assert.deepEqual(texts(waited), ["RESULT"]);
    assert.equal(terminated.missingCell, true);
    assert.deepEqual(commits, STORED);
  });
}

test("an operation on a closed cell does not bind its context again", (t) => {
  const runtime = new CodeModeDelegateRuntime(() => undefined);
  t.after(() => {
    runtime.clear();
  });
  const context = { cwd: tmpdir() };
  runtime.bindCell("1", context);
  runtime.updateCellContext("1", context);
  runtime.notifyDirect("1", "live");
  runtime.closeCell("1");
  runtime.updateCellContext("1", context);
  assert.throws(() => {
    runtime.notifyDirect("1", "closed");
  }, /cell is unavailable/);
});
