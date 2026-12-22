import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { isFunction, type RuntimeValue } from "@choco-pi/shared/runtime-values";
import { STALE_CONTEXT_ERROR_PREFIX } from "@choco-pi/shared/lifecycle";
import type { ActionableWarningRecord } from "../clients/actionable-warnings.ts";
import { getProjectDataDirAsync } from "../clients/file-utils.ts";
import { RuntimeCoordinator } from "../clients/runtime-coordinator.ts";
import {
  getAmbientAbortSignal,
  runWithAmbientAbortSignal,
  safeSpawnAsync,
} from "../clients/safe-spawn.ts";
import { _resetSessionLifecycleForTests } from "../clients/session-lifecycle.ts";
import { createActivation } from "../extension/activation.ts";
import { registerQuietWindowHooks } from "../extension/quiet-window-hooks.ts";
import {
  registerSessionShutdown,
  registerSessionStartHooks,
} from "../extension/session-lifecycle.ts";
import { registerToolHooks } from "../extension/tool-hooks.ts";
import { registerTurnHooks } from "../extension/turn-hooks.ts";

interface Receipt {
  readonly file: string;
  readonly turnIndex: number;
  readonly autofixMode: "immediate" | "deferred";
  readonly signal: AbortSignal | undefined;
}

function warning(id: string): ActionableWarningRecord {
  return {
    id,
    filePath: id,
    displayPath: id,
    line: 1,
    severity: "warning",
    tool: "fixture",
    message: id,
    origin: "dispatch",
    actions: [],
    suppressed: false,
  };
}

class ObservedRuntime extends RuntimeCoordinator {
  readonly receipts: Receipt[] = [];
  readonly analyses: Omit<Receipt, "file" | "autofixMode">[] = [];
  readonly warningsAtTurnEnd: string[][] = [];
  onReceipt: ((file: string) => Promise<void> | void) | undefined;
  turnEndFailure: Error | undefined;

  override recordMutationToolReceipt(filePath: string, toolName: "write" | "edit") {
    const receipt = super.recordMutationToolReceipt(filePath, toolName);
    const file = filePath.split("/").at(-1) ?? filePath;
    this.receipts.push({
      file,
      turnIndex: this.turnIndex,
      autofixMode: receipt.autofixMode,
      signal: getAmbientAbortSignal(),
    });
    this.recordActionableWarnings([warning(file)]);
    void this.onReceipt?.(file);
    return receipt;
  }

  override nextWriteIndex(): number {
    this.analyses.push({ turnIndex: this.turnIndex, signal: getAmbientAbortSignal() });
    return super.nextWriteIndex();
  }

  override clearActionableWarnings(): void {
    if (this.turnEndFailure) throw this.turnEndFailure;
    this.warningsAtTurnEnd.push(this.peekActionableWarnings().map(({ id }) => id));
    super.clearActionableWarnings();
  }
}

function withEnv(t: TestContext, env: Record<string, string>): void {
  const previous = Object.keys(env).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function invoke(fn: RuntimeValue, ...args: RuntimeValue[]): Promise<RuntimeValue> {
  assert.ok(isFunction(fn));
  return Promise.resolve(fn(...args));
}

function createSessionContext(cwd: string, id: string) {
  const statuses: string[] = [];
  const staleReads: string[] = [];
  let expired = false;
  const whileCurrent = <T>(name: string, value: T): T => {
    if (!expired) return value;
    staleReads.push(name);
    throw new Error(STALE_CONTEXT_ERROR_PREFIX);
  };
  const ui = {
    notify: () => {},
    setStatus: (_key: string, text: string) => {
      statuses.push(text);
    },
    theme: { fg: (_color: string, text: string) => text },
  };
  const ctx = (signal?: AbortSignal) => ({
    get cwd() {
      return whileCurrent("cwd", cwd);
    },
    get signal() {
      return whileCurrent("signal", signal);
    },
    get ui() {
      return whileCurrent("ui", ui);
    },
    isIdle: () => whileCurrent("isIdle", true),
    isProjectTrusted: () => whileCurrent("isProjectTrusted", true),
    get sessionManager() {
      return whileCurrent("sessionManager", { getSessionId: () => id });
    },
  });
  const expire = () => {
    expired = true;
  };
  return { ctx, statuses, staleReads, expire };
}

async function openSession(
  runtime: RuntimeCoordinator,
  cwd: string,
  id: string,
  quietWindow: boolean,
) {
  const messages: string[] = [];
  const handlers = new Map<string, RuntimeValue[]>();
  const host = {
    on: (event: string, handler: RuntimeValue) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return () => {};
    },
    events: { on: () => () => {}, emit: () => {} },
    registerFlag: () => {},
    getFlag: (name: string) =>
      name === "no-lsp" ||
      name === "no-lazy-tools" ||
      (quietWindow && name === "lens-turn-summary"),
    sendMessage: (message: { content: string }) => {
      messages.push(message.content);
    },
    getActiveTools: () => [],
    setActiveTools: () => {},
    getAllTools: () => [],
  };
  const activation = await invoke(createActivation, host, runtime);
  await invoke(registerSessionStartHooks, activation, {
    LAZY_TOOL_CATALOG: [],
    rememberedLazyTools: new Set(),
  });
  await invoke(registerToolHooks, activation);
  await invoke(registerTurnHooks, activation);
  if (quietWindow) await invoke(registerQuietWindowHooks, activation);
  await invoke(registerSessionShutdown, activation);
  const { ctx, statuses, staleReads, expire } = createSessionContext(cwd, id);
  const fire = async (
    event: string,
    payload: Record<string, RuntimeValue>,
    signal?: AbortSignal,
  ) => {
    const results: RuntimeValue[] = [];
    for (const handler of handlers.get(event) ?? []) {
      results.push(await invoke(handler, { type: event, ...payload }, ctx(signal)));
    }
    return results;
  };
  let calls = 0;
  const toolResult = (toolName: "write" | "edit", file: string, signal?: AbortSignal) => {
    calls += 1;
    return fire(
      "tool_result",
      {
        toolName,
        toolCallId: `${id}-${calls}`,
        input: { path: join(cwd, file) },
        content: [],
        isError: false,
      },
      signal,
    );
  };
  return {
    messages,
    statuses,
    staleReads,
    expire,
    toolResult,
    agentSettled: () => fire("agent_settled", {}),
    start: (reason = "startup") => fire("session_start", { reason }),
    turnStart: () => fire("turn_start", {}),
    turnEnd: () => fire("turn_end", {}),
    agentEnd: () => fire("agent_end", { messages: [] }),
    shutdown: () => fire("session_shutdown", {}),
    mutate: async (toolName: "write" | "edit", file: string, signal?: AbortSignal) => {
      await writeFile(join(cwd, file), `${id} ${calls}\n`);
      await toolResult(toolName, file, signal);
    },
  };
}

async function createWorkspace(t: TestContext, quietWindow = false) {
  withEnv(t, {
    CHOCO_PI_LSP_STARTUP_MODE: "minimal",
    CHOCO_PI_LSP_COLD_START_QUICK: "0",
    CHOCO_PI_LSP_SUBAGENT_FULL: "1",
  });
  _resetSessionLifecycleForTests();
  const cwd = await mkdtemp(join(tmpdir(), "lsp-turn-state-"));
  const runtime = new ObservedRuntime();
  runtime.projectRoot = cwd;
  const primary = await openSession(runtime, cwd, "primary", quietWindow);
  const secondary = await openSession(runtime, cwd, "secondary", quietWindow);
  await primary.start();
  await secondary.start();
  t.after(async () => {
    await secondary.shutdown();
    await primary.shutdown();
    _resetSessionLifecycleForTests();
    await rm(cwd, { recursive: true, force: true });
  });
  return { cwd, runtime, primary, secondary };
}

test("interleaved turns of two sessions keep their own turn index, written files, and warnings", async (t) => {
  const { runtime, primary, secondary } = await createWorkspace(t);
  await primary.turnStart();
  await primary.mutate("write", "p.txt");
  await secondary.turnStart();
  await secondary.mutate("write", "s.txt");
  await primary.mutate("edit", "p.txt");
  await primary.mutate("write", "p.txt");
  await secondary.mutate("write", "s.txt");

  assert.deepEqual(
    runtime.receipts.map(({ file, turnIndex, autofixMode }) => [file, turnIndex, autofixMode]),
    [
      ["p.txt", 1, "immediate"],
      ["s.txt", 1, "immediate"],
      ["p.txt", 1, "deferred"],
      ["p.txt", 1, "deferred"],
      ["s.txt", 1, "immediate"],
    ],
  );
  await primary.turnEnd();
  assert.deepEqual(runtime.warningsAtTurnEnd, [["p.txt"]]);
});

test("each session's turn end consumes only the files that session modified", async (t) => {
  const { runtime, primary, secondary } = await createWorkspace(t);
  await primary.turnStart();
  await secondary.turnStart();
  await primary.mutate("write", "p.txt");
  await secondary.mutate("write", "s.txt");
  await primary.turnEnd();
  await secondary.turnEnd();
  assert.deepEqual(runtime.warningsAtTurnEnd, [["p.txt"], ["s.txt"]]);
  await primary.turnEnd();
  assert.equal(runtime.warningsAtTurnEnd.length, 2);
});

test("a restarted session finishes the turn its previous process left behind", async (t) => {
  const { cwd, primary, secondary } = await createWorkspace(t);
  await primary.mutate("write", "p.txt");
  await secondary.mutate("write", "s.txt");
  _resetSessionLifecycleForTests();
  const restarted = new ObservedRuntime();
  restarted.projectRoot = cwd;
  const resumed = await openSession(restarted, cwd, "secondary", false);
  await resumed.start("resume");
  await resumed.turnEnd();
  assert.equal(restarted.warningsAtTurnEnd.length, 1);
  await resumed.turnEnd();
  assert.equal(restarted.warningsAtTurnEnd.length, 1);
});

test("turn state files disappear with their turn, and with sessions that ended long ago", async (t) => {
  const { cwd, primary, secondary } = await createWorkspace(t);
  const dataDir = await getProjectDataDirAsync(cwd);
  const directory = join(dataDir, "turn-state");
  const stored = async () =>
    (await readdir(directory).catch(() => [])).sort((a, b) => a.localeCompare(b));
  await primary.mutate("write", "p.txt");
  await secondary.mutate("write", "s.txt");
  assert.equal((await stored()).length, 2);
  await primary.turnEnd();
  assert.equal((await stored()).length, 1);

  const exited = spawn(process.execPath, ["-e", ""]);
  await once(exited, "exit");
  const [pending] = await stored();
  const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
  const leave = async (name: string, pid: number | undefined, modified: Date) => {
    const file = join(directory, name);
    await writeFile(
      file,
      JSON.stringify({
        files: {},
        turnCycles: 0,
        maxCycles: 3,
        lastUpdated: modified.toISOString(),
        sessionId: name,
        pid,
      }),
    );
    await utimes(file, modified, modified);
  };
  await leave("ended.json", exited.pid, twoDaysAgo);
  await leave("ended-in-this-process.json", process.pid, twoDaysAgo);
  await leave("ended-recently.json", exited.pid, new Date());
  await leave("running-elsewhere.json", process.ppid, twoDaysAgo);
  await utimes(join(directory, pending ?? ""), twoDaysAgo, twoDaysAgo);
  await writeFile(join(dataDir, "turn-state.json"), "{}");
  await primary.start("new");
  const kept = [pending ?? "", "ended-recently.json", "running-elsewhere.json"].sort((a, b) =>
    a.localeCompare(b),
  );
  const deadline = Date.now() + 5000;
  while ((await stored()).length > kept.length && Date.now() < deadline) await delay(10);
  assert.deepEqual(await stored(), kept);
  assert.equal((await readdir(dataDir)).includes("turn-state.json"), false);
});

test("a secondary shutdown drops only its own turn state", async (t) => {
  const { runtime, primary, secondary } = await createWorkspace(t);
  await primary.turnStart();
  await secondary.turnStart();
  await secondary.turnStart();
  const late = secondary.mutate("write", "late.txt");
  await secondary.shutdown();
  await late;
  assert.deepEqual(runtime.secondarySessionIds, []);
  runtime.receipts.length = 0;
  await primary.mutate("write", "p.txt");
  await secondary.start();
  await secondary.turnStart();
  await secondary.mutate("write", "s.txt");
  assert.deepEqual(
    runtime.receipts.map(({ file, turnIndex }) => [file, turnIndex]),
    [
      ["p.txt", 1],
      ["s.txt", 1],
    ],
  );
});

test("a primary restart keeps the turn state of a live secondary", async (t) => {
  const { runtime, primary, secondary } = await createWorkspace(t);
  await primary.turnStart();
  await secondary.turnStart();
  await secondary.mutate("write", "s.txt");
  await primary.start("new");
  await secondary.mutate("edit", "s.txt");
  await secondary.mutate("write", "s.txt");
  await primary.turnStart();
  await primary.mutate("write", "p.txt");
  assert.deepEqual(
    runtime.receipts.map(({ file, turnIndex, autofixMode }) => [file, turnIndex, autofixMode]),
    [
      ["s.txt", 1, "immediate"],
      ["s.txt", 1, "deferred"],
      ["s.txt", 1, "deferred"],
      ["p.txt", 1, "immediate"],
    ],
  );
});

test("parallel tool results each see their own abort signal", async (t) => {
  const { runtime, primary, secondary } = await createWorkspace(t);
  const first = new AbortController().signal;
  const second = new AbortController().signal;
  await Promise.all([
    primary.mutate("write", "p.txt", first),
    secondary.mutate("write", "s.txt", second),
  ]);
  const seen = new Map(runtime.receipts.map(({ file, signal }) => [file, signal]));
  assert.equal(seen.get("p.txt"), first);
  assert.equal(seen.get("s.txt"), second);
  const analyzed = new Set(runtime.analyses.map(({ signal }) => signal));
  assert.ok(analyzed.has(first) && analyzed.has(second));
});

test("work that outlives a handler stops seeing the handler's abort signal", async () => {
  const { signal } = new AbortController();
  let background: Promise<AbortSignal | undefined> | undefined;
  const during = await runWithAmbientAbortSignal(signal, () => {
    background = delay(20).then(getAmbientAbortSignal);
    return Promise.resolve(getAmbientAbortSignal());
  });
  assert.equal(during, signal);
  assert.equal(await background, undefined);
});

test("a turn summary is sent to the session whose turn produced it", async (t) => {
  const { runtime, primary, secondary } = await createWorkspace(t, true);
  runtime.onReceipt = (file) => {
    runtime.turnSummary.recordFormat(file, { tool: "fixture" });
  };
  await primary.mutate("write", "p.txt");
  await secondary.mutate("write", "s.txt");
  await primary.agentSettled();
  while (primary.messages.length === 0) await delay(5);
  await delay(20);
  await secondary.agentSettled();
  while (secondary.messages.length === 0) await delay(5);
  assert.match(primary.messages.join("\n"), /1 reformatted/);
  assert.match(secondary.messages.join("\n"), /1 reformatted/);
  assert.equal(primary.messages.length, 1);
});

test("a debounced result runs only when its own session flushes it", async (t) => {
  const { runtime, primary, secondary } = await createWorkspace(t);
  withEnv(t, { CHOCO_PI_LSP_TOOL_RESULT_DEBOUNCE_MS: "1000" });
  await primary.turnStart();
  await secondary.turnStart();
  await secondary.turnStart();
  const signal = new AbortController().signal;
  const pending = primary.mutate("write", "p.txt", signal);
  while (runtime.receipts.length === 0) await delay(5);
  await delay(20);
  await secondary.agentEnd();
  assert.equal(runtime.analyses.length, 0);
  await primary.agentEnd();
  assert.deepEqual(
    runtime.analyses.map((analysis) => [analysis.turnIndex, analysis.signal === signal]),
    [[1, true]],
  );
  await pending;
});

for (const debounceMs of ["0", "50"]) {
  test(`two sessions editing one file each get their own analysis (debounce ${debounceMs} ms)`, async (t) => {
    const { cwd, runtime, primary, secondary } = await createWorkspace(t);
    withEnv(t, { CHOCO_PI_LSP_TOOL_RESULT_DEBOUNCE_MS: debounceMs });
    await primary.turnStart();
    await secondary.turnStart();
    await secondary.turnStart();
    await writeFile(join(cwd, "shared.txt"), "shared\n");
    const first = new AbortController().signal;
    const second = new AbortController().signal;
    const results = await Promise.all([
      primary.toolResult("write", "shared.txt", first),
      secondary.toolResult("write", "shared.txt", second),
    ]);
    runtime.analyses.sort((left, right) => left.turnIndex - right.turnIndex);
    assert.deepEqual(
      runtime.analyses.map(({ turnIndex, signal }) => [
        turnIndex,
        signal === first,
        signal === second,
      ]),
      [
        [1, true, false],
        [2, false, true],
      ],
    );
    for (const [result] of results) assert.match(JSON.stringify(result ?? null), /✓/);
  });
}

type Session = Awaited<ReturnType<typeof openSession>>;
const suspendedHandlers: Array<[string, (session: Session) => Promise<RuntimeValue>]> = [
  ["turn_end", (session) => session.turnEnd()],
  ["agent_end", (session) => session.agentEnd()],
  ["agent_settled", (session) => session.agentSettled()],
  ["tool_result", (session) => session.toolResult("write", "p.txt")],
  ["session_start", (session) => session.start("new")],
];

for (const [event, emit] of suspendedHandlers) {
  test(`a suspended ${event} handler never touches an expired context`, async (t) => {
    const { cwd, primary } = await createWorkspace(t, true);
    await writeFile(join(cwd, "p.txt"), "late\n");
    const suspended = emit(primary);
    primary.expire();
    await suspended;
    assert.deepEqual(primary.staleReads, []);
  });
}

test("a session that shut down gets no late status update", async (t) => {
  const { runtime, primary, secondary } = await createWorkspace(t);
  withEnv(t, { CHOCO_PI_LSP_TOOL_RESULT_DEBOUNCE_MS: "1000" });
  for (const session of [secondary, primary]) {
    runtime.receipts.length = 0;
    const pending = session.mutate("write", "p.txt");
    while (runtime.receipts.length === 0) await delay(5);
    await delay(20);
    session.statuses.length = 0;
    const suspended = [pending, session.agentEnd(), session.turnEnd()];
    const closed = session.shutdown();
    await Promise.all([...suspended, closed]);
    assert.deepEqual(session.statuses, []);
  }
});

test("a failure at turn end that is not a stale context reaches the host", async (t) => {
  const { runtime, primary } = await createWorkspace(t);
  await primary.mutate("write", "p.txt");
  runtime.turnEndFailure = new Error("fixture failure");
  await assert.rejects(primary.turnEnd(), /fixture failure/);
  runtime.turnEndFailure = new Error(STALE_CONTEXT_ERROR_PREFIX);
  await primary.turnEnd();
  runtime.turnEndFailure = undefined;
});

test("only the primary session's turn end saves the primary's session state", async (t) => {
  const { cwd, primary, secondary } = await createWorkspace(t);
  const directory = join(await getProjectDataDirAsync(cwd), "sessions");
  const saved = async (): Promise<string[]> => {
    try {
      return await readdir(directory);
    } catch {
      return [];
    }
  };
  await secondary.mutate("write", "s.txt");
  await secondary.turnEnd();
  await delay(200);
  assert.equal((await saved()).length, 0);
  await primary.turnEnd();
  const deadline = Date.now() + 5000;
  while (!(await saved()).includes("primary.json") && Date.now() < deadline) await delay(10);
  assert.deepEqual(await saved(), ["primary.json"]);
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function isGoneWithin(pid: number, waitMs: number): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  while (isAlive(pid)) {
    if (Date.now() >= deadline) return false;
    await delay(10);
  }
  return true;
}

test(
  "a session shutdown stops that session's children and no other session's",
  { skip: process.platform === "win32" },
  async (t) => {
    const { cwd, runtime, primary, secondary } = await createWorkspace(t);
    const pids = new Map<string, number>();
    const spawned: Promise<unknown>[] = [];
    runtime.onReceipt = (file) => {
      const pidFile = join(cwd, `${file}.pid`);
      spawned.push(safeSpawnAsync("sh", ["-c", 'sleep 60 & echo $! > "$0"; wait', pidFile]));
    };
    t.after(async () => {
      for (const pid of pids.values()) if (isAlive(pid)) process.kill(pid, "SIGKILL");
      await Promise.all(spawned);
    });
    await primary.mutate("write", "p.txt");
    await secondary.mutate("write", "s.txt");
    for (const file of ["p.txt", "s.txt"]) {
      let pid = 0;
      while (!pid) {
        await delay(10);
        pid = Number(await readFile(join(cwd, `${file}.pid`), "utf-8").catch(() => ""));
      }
      pids.set(file, pid);
    }
    await secondary.shutdown();
    assert.ok(await isGoneWithin(pids.get("s.txt") ?? 0, 2000));
    assert.ok(isAlive(pids.get("p.txt") ?? 0));
    await primary.shutdown();
    assert.ok(await isGoneWithin(pids.get("p.txt") ?? 0, 2000));
  },
);
