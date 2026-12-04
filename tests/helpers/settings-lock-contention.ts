import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { agentSettingsPath } from "@choco-pi/shared/agent-settings";
import { parseJsonValue, type JsonData } from "@choco-pi/shared/json";
import { errorCode } from "@choco-pi/shared/value-guards";

const FS_TRACE = new URL("./fs-trace.ts", import.meta.url);
const WRITER_CHILD = fileURLToPath(new URL("./settings-writer-child.ts", import.meta.url));
const LOCK_ATTEMPT_TIMEOUT_MS = 60_000;
const POLL_INTERVAL_MS = 10;

/** A settings writer, named by module and export, that a test runs in a child process. */
export type LockedSettingsWriter = {
  module: URL;
  exportName: string;
  args: readonly JsonData[];
};

type WriterExit = { code: number | null; stdout: string; stderr: string };

type WriterProcess = {
  exited: Promise<WriterExit>;
  hasExited: () => boolean;
  stderr: () => string;
  stop: () => void;
};

function startWriter(
  agentDir: string,
  traceLog: string,
  writer: LockedSettingsWriter,
): WriterProcess {
  const child = spawn(
    process.execPath,
    [
      "--import",
      FS_TRACE.href,
      WRITER_CHILD,
      writer.module.href,
      writer.exportName,
      JSON.stringify(writer.args),
    ],
    {
      env: { ...process.env, FS_TRACE_ROOT: agentDir, FS_TRACE_LOG: traceLog },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  let finished = false;
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  const exited = new Promise<WriterExit>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code: number | null) => {
      finished = true;
      resolve({ code, stdout, stderr });
    });
  });
  return {
    exited,
    hasExited: () => finished,
    stderr: () => stderr,
    stop: () => {
      if (!finished) child.kill();
    },
  };
}

async function traceText(traceLog: string): Promise<string> {
  try {
    return await readFile(traceLog, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return "";
    throw error;
  }
}

async function waitForLockAttempt(traceLog: string, lockPath: string, writer: WriterProcess) {
  const attempt = `mkdir ${lockPath}`;
  const deadline = Date.now() + LOCK_ATTEMPT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if ((await traceText(traceLog)).split("\n").includes(attempt)) return;
    if (writer.hasExited()) {
      assert.fail(
        `the writer exited before it tried to take the settings lock:\n${writer.stderr()}`,
      );
    }
    await delay(POLL_INTERVAL_MS);
  }
  assert.fail("the writer never tried to take the settings lock");
}

async function writerResult(writer: WriterProcess): Promise<JsonData> {
  const { code, stdout, stderr } = await writer.exited;
  assert.equal(code, 0, `the writer failed:\n${stderr}`);
  return parseJsonValue(stdout);
}

/**
 * Holds the agent settings lock, runs `writer` in a child process, and waits until the child tries to take
 * the lock. It then checks that `settings.json` is untouched, runs `whileLocked` (which changes files the
 * way a concurrent settings writer would), and releases the lock. Resolves with the writer's JSON result.
 */
export async function runWhileSettingsLocked(
  agentDir: string,
  writer: LockedSettingsWriter,
  whileLocked: () => Promise<void>,
): Promise<JsonData> {
  const settingsPath = agentSettingsPath(agentDir);
  const lockPath = `${settingsPath}.lock`;
  const scratch = await mkdtemp(path.join(tmpdir(), "choco-pi-lock-trace-"));
  const before = await readFile(settingsPath, "utf8");
  await mkdir(lockPath);
  const child = startWriter(agentDir, path.join(scratch, "trace.log"), writer);
  try {
    try {
      await waitForLockAttempt(path.join(scratch, "trace.log"), lockPath, child);
      assert.equal(await readFile(settingsPath, "utf8"), before, "the writer waits for the lock");
      await whileLocked();
    } finally {
      await rm(lockPath, { recursive: true, force: true });
    }
    return await writerResult(child);
  } finally {
    child.stop();
    await rm(scratch, { recursive: true, force: true });
  }
}
