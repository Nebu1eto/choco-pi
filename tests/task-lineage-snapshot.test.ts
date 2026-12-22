import assert from "node:assert/strict";
import fs from "node:fs";
import { appendFile, mkdtemp, rename, rm, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { isJsonData, jsonObjectOf } from "@choco-pi/shared/json";
import type {
  ExtensionContext,
  ExtensionEvent,
  SessionHeader,
} from "@earendil-works/pi-coding-agent";
import { createTaskLineageExtension } from "../profile/extensions/task-lineage.ts";
import { isString } from "../profile/extensions/lib/runtime-values.ts";
import {
  listProjectSessionJsonl,
  TASK_BOUNDARY_CUSTOM_TYPE,
  type JsonObject,
  type JsonValue,
  type TaskLineageSummary,
} from "../profile/extensions/task-lineage/store.ts";
import {
  defaultExtensionContext,
  loadFixtureExtension,
  makeReadonlySessionManager,
} from "./helpers/host-fixtures.ts";
import { makeAssistantMessage } from "./test-fixtures.ts";

const START = "2026-09-01T00:00:00.000Z";
const ROOT_ID = "root-session";

function sessionHeader(id: string, parentSession?: string): SessionHeader {
  const header: SessionHeader = { type: "session", id, timestamp: START, cwd: "/project" };
  if (parentSession !== undefined) header.parentSession = parentSession;
  return header;
}

function writeSession(
  directory: string,
  id: string,
  parentSession?: string,
  content = "",
): Promise<void> {
  const header = JSON.stringify(sessionHeader(id, parentSession));
  return writeFile(path.join(directory, `${id}.jsonl`), `${header}\n${content}`);
}

function usageLine(id: string, total: number): string {
  const message = { role: "assistant", content: [], usage: { cost: { total } } };
  return `${JSON.stringify({ type: "message", id, timestamp: START, message })}\n`;
}

async function sessionDirectory(t: TestContext): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "task-lineage-snapshot-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function recordFileOpens(t: TestContext): string[] {
  const opened: string[] = [];
  const createReadStream = fs.createReadStream;
  t.mock.method(fs, "createReadStream", (...args: Parameters<typeof createReadStream>) => {
    opened.push(String(args[0]));
    return createReadStream(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return opened;
}

async function startSession(directory: string) {
  const rootFile = path.join(directory, `${ROOT_ID}.jsonl`);
  const starts: JsonObject[] = [];
  const summaries: TaskLineageSummary[] = [];
  let pending = "";
  let recordCount = 0;
  let taskCount = 0;
  const append = (customType: string, data: JsonValue): void => {
    recordCount += 1;
    const id = `record-${recordCount}`;
    pending += `${JSON.stringify({ type: "custom", id, timestamp: START, customType, data })}\n`;
    const record = jsonObjectOf(data);
    if (customType === TASK_BOUNDARY_CUSTOM_TYPE && record?.event === "start") starts.push(record);
  };
  const flush = async (): Promise<void> => {
    const content = pending;
    pending = "";
    await appendFile(rootFile, content);
  };
  const extension = await loadFixtureExtension(
    createTaskLineageExtension({
      now: () => START,
      createTaskId: () => {
        taskCount += 1;
        return `task-${taskCount}`;
      },
      writeTaskSummary: (_directory, summary) => {
        summaries.push(summary);
        return Promise.resolve("");
      },
    }),
    {
      appendEntry: (customType, data) => {
        assert.ok(isJsonData(data));
        append(customType, data);
      },
    },
  );
  const ctx: ExtensionContext = {
    ...defaultExtensionContext(),
    sessionManager: makeReadonlySessionManager({
      getSessionId: () => ROOT_ID,
      getSessionFile: () => rootFile,
      getSessionDir: () => directory,
      getHeader: () => sessionHeader(ROOT_ID),
      getBranch: () => [],
    }),
  };
  const emit = async (event: ExtensionEvent): Promise<void> => {
    for (const handler of extension.handlers(event.type)) await handler(event, ctx);
  };
  await emit({ type: "session_start", reason: "startup" });
  return {
    rootFile,
    starts,
    summaries,
    async prompt(): Promise<void> {
      await emit({ type: "input", text: "work", source: "interactive" });
      await emit({
        type: "message_start",
        message: { role: "user", content: "work", timestamp: 1 },
      });
      await flush();
      await emit({ type: "agent_end", messages: [makeAssistantMessage({ stopReason: "stop" })] });
      await emit({ type: "agent_settled", aborted: false });
      await flush();
    },
  };
}

function recordedCursors(start: JsonObject | undefined): string[] {
  const sessions = jsonObjectOf(start?.snapshot)?.sessions;
  assert.ok(Array.isArray(sessions));
  return sessions.map((entry) => {
    const sessionId = jsonObjectOf(entry)?.sessionId;
    assert.ok(isString(sessionId));
    return sessionId;
  });
}

test("a second prompt opens no unchanged session and does not repeat the session list", async (t) => {
  const directory = await sessionDirectory(t);
  await writeSession(directory, ROOT_ID);
  const others = Array.from({ length: 1_500 }, (_, index) => `other-${index}`);
  for (const id of others) await writeSession(directory, id);
  const opened = recordFileOpens(t);
  const session = await startSession(directory);

  await session.prompt();
  assert.equal(new Set(opened).size, 1_501);
  assert.equal(recordedCursors(session.starts[0]).length, 1_501);

  opened.length = 0;
  await session.prompt();
  assert.deepEqual(
    opened.filter((file) => file !== session.rootFile),
    [],
  );
  assert.deepEqual(recordedCursors(session.starts[1]), [ROOT_ID]);
});

test("a task start that records only changes still audits against every earlier session", async (t) => {
  const directory = await sessionDirectory(t);
  await writeSession(directory, ROOT_ID);
  const rootFile = path.join(directory, `${ROOT_ID}.jsonl`);
  await writeSession(directory, "earlier-child", rootFile, usageLine("old-usage", 100));
  await writeSession(directory, "growing", undefined, usageLine("old-growth", 10));
  const session = await startSession(directory);
  await session.prompt();

  await appendFile(path.join(directory, "growing.jsonl"), usageLine("new-growth", 20));
  await writeSession(directory, "between-prompts", rootFile, usageLine("between", 5));
  await session.prompt();

  assert.deepEqual(recordedCursors(session.starts[1]), ["between-prompts", "growing", ROOT_ID]);
  assert.deepEqual(
    session.summaries[1]?.participants.map((participant) => participant.sessionId),
    [ROOT_ID],
  );
  assert.equal(session.summaries[1]?.metrics.usageCost, 0);

  await unlink(path.join(directory, "growing.jsonl"));
  await session.prompt();
  assert.deepEqual(recordedCursors(session.starts[2]), [
    "between-prompts",
    "earlier-child",
    ROOT_ID,
  ]);
});

test("a changed session file is read again", async (t) => {
  const directory = await sessionDirectory(t);
  await writeSession(directory, "first");
  const file = path.join(directory, "first.jsonl");
  await listProjectSessionJsonl(directory);

  await writeFile(file, `${JSON.stringify(sessionHeader("renamed-session"))}\n`);
  const changed = await listProjectSessionJsonl(directory);
  assert.deepEqual(
    changed.sessions.map((entry) => entry.sessionId),
    ["renamed-session"],
  );
});

for (const replaced of [true, false]) {
  test(`a session file ${replaced ? "replaced" : "rewritten"} with the same size and mtime is read again`, async (t) => {
    const directory = await sessionDirectory(t);
    await writeSession(directory, "session-a");
    const file = path.join(directory, "session-a.jsonl");
    const written = new Date(START);
    await utimes(file, written, written);
    await listProjectSessionJsonl(directory);
    const before = await stat(file);

    const source = replaced ? path.join(directory, "incoming") : file;
    await writeFile(source, `${JSON.stringify(sessionHeader("session-b"))}\n`);
    await utimes(source, written, written);
    if (replaced) await rename(source, file);
    const after = await stat(file);
    assert.deepEqual([after.size, after.mtimeMs], [before.size, before.mtimeMs]);

    const changed = await listProjectSessionJsonl(directory);
    assert.deepEqual(
      changed.sessions.map((entry) => entry.sessionId),
      ["session-b"],
    );
  });
}
