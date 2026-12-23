import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, open, readFile, rm, rmdir, writeFile, type FileHandle } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import {
  AgentSettingsLockError,
  migrateLegacySettings,
  updateChocoPiSection,
} from "../src/agent-settings.ts";
import { createAgentDir, readSection } from "./agent-dir-fixture.ts";

const runFile = promisify(execFile);
const MODULE_URL = new URL("../src/agent-settings.ts", import.meta.url).href;
const UPDATE_SECTION = `
  const { updateChocoPiSection } = await import(process.argv[1]);
  await updateChocoPiSection(process.argv[2], "second", () => ({ from: "second" }));
`;
const MIGRATE_SECTION = `
  const { migrateLegacySettings } = await import(process.argv[1]);
  await migrateLegacySettings({
    agentDir: process.argv[2],
    section: "killed",
    legacyPaths: [process.argv[3]],
    convert: (value) => ({ kind: "converted", value }),
  });
`;

function runNode(context: TestContext, script: string, ...args: string[]): ChildProcess {
  const child = spawn(
    process.execPath,
    ["--input-type=module", "-e", script, MODULE_URL, ...args],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
  context.after(() => child.kill("SIGKILL"));
  return child;
}

async function createLegacyPipe(root: string): Promise<string> {
  const pipe = path.join(root, "legacy.json");
  await runFile("mkfifo", [pipe]);
  return pipe;
}

function openOnceReaderIsInsideLock(pipe: string): Promise<FileHandle> {
  return open(pipe, "w");
}

test("a writer that takes over a stale file lock waits for the writer already inside", async (t) => {
  const { root, agentDir, settingsPath } = await createAgentDir(t);
  const pipe = await createLegacyPipe(root);
  const first = migrateLegacySettings({
    agentDir,
    section: "first",
    legacyPaths: [pipe],
    convert: (value) => ({ kind: "converted", value }),
  });
  const insideLock = await openOnceReaderIsInsideLock(pipe);
  await rmdir(`${settingsPath}.lock`);
  const second = runNode(t, UPDATE_SECTION, agentDir);
  const secondExit = once(second, "exit");
  await Promise.race([secondExit, delay(2_000)]);
  const finishedInsideFirst = second.exitCode !== null;
  await insideLock.writeFile(JSON.stringify({ from: "first" }));
  await insideLock.close();
  assert.equal((await first).kind, "migrated");
  assert.deepEqual(await secondExit, [0, null]);
  assert.deepEqual(
    [await readSection(agentDir, "first"), await readSection(agentDir, "second")],
    [{ from: "first" }, { from: "second" }],
  );
  assert.equal(finishedInsideFirst, false);
});

test("a writer killed inside the lock does not block the next one", async (t) => {
  const { root, agentDir, settingsPath } = await createAgentDir(t);
  const pipe = await createLegacyPipe(root);
  const killed = runNode(t, MIGRATE_SECTION, agentDir, pipe);
  const insideLock = await openOnceReaderIsInsideLock(pipe);
  killed.kill("SIGKILL");
  await once(killed, "exit");
  await insideLock.close();
  await rmdir(`${settingsPath}.lock`);
  await updateChocoPiSection(agentDir, "next", () => ({ from: "next" }));
  assert.deepEqual(await readSection(agentDir, "next"), { from: "next" });
});

test("a lock that cannot be checked refuses the write and keeps the file", async (t) => {
  const { agentDir, settingsPath } = await createAgentDir(t);
  const lockDirectory = `${settingsPath}.choco-lock`;
  await writeFile(settingsPath, "{}");
  await writeFile(lockDirectory, "");
  const update = () => updateChocoPiSection(agentDir, "next", () => ({ from: "next" }));
  await assert.rejects(update, AgentSettingsLockError);
  await rm(lockDirectory);
  await mkdir(lockDirectory);
  await writeFile(path.join(lockDirectory, "gen-1.json"), "not a record");
  await assert.rejects(update, AgentSettingsLockError);
  assert.equal(await readFile(settingsPath, "utf8"), "{}");
});
