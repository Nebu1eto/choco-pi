import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { type EditorContextDocument, isEditorContextDocument } from "../src/protocol.ts";

const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

function runCli(
  args: readonly string[],
  environment: NodeJS.ProcessEnv,
): Promise<{ code: number | null; stderr: string; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      env: environment,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => (stdout += chunk));
    child.stderr.on("data", (chunk: string) => (stderr += chunk));
    child.once("error", reject);
    child.once("close", (code) => {
      resolve({ code, stderr, stdout });
    });
  });
}

const SELECTION_SENTINEL = "PRIVATE-PHASE5-SELECTION";

interface PublishFixture {
  workspace: string;
  bufferPath: string;
  contextPath: string;
  environment: NodeJS.ProcessEnv;
  baseArgs: readonly string[];
}

async function createPublishFixture(root: string): Promise<PublishFixture> {
  const agentDirectory = join(root, "agent");
  const bridgeDirectory = join(agentDirectory, "choco-pi", "session-bridge");
  const liveDirectory = join(bridgeDirectory, "live");
  const workspace = join(root, "workspace");
  const bufferPath = join(workspace, "src", "example.ts");
  await Promise.all([
    mkdir(liveDirectory, { recursive: true }),
    mkdir(join(workspace, "src"), { recursive: true }),
  ]);
  await writeFile(
    join(liveDirectory, "session-1.owner-1.json"),
    `${JSON.stringify({
      version: 1,
      sessionId: "session-1",
      sessionFile: join(root, "session-1.jsonl"),
      cwd: workspace,
      pid: process.pid,
      ownerId: "owner-1",
      status: "idle",
      updatedAt: new Date().toISOString(),
    })}\n`,
  );
  return {
    workspace,
    bufferPath,
    contextPath: join(bridgeDirectory, "editor-context", "session-1.owner-1.json"),
    environment: {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDirectory,
      PHASE5_SELECTION: SELECTION_SENTINEL,
    },
    baseArgs: [
      "publish",
      "--session-id",
      "session-1",
      "--owner-id",
      "owner-1",
      "--cwd",
      workspace,
      "--path",
      bufferPath,
      "--line",
      "4",
      "--column",
      "8",
      "--language",
      "TypeScript",
      "--symbol",
      "Example.run",
    ],
  };
}

async function publishWithoutSelection(
  args: readonly string[],
  environment: NodeJS.ProcessEnv,
  contextPath: string,
): Promise<EditorContextDocument> {
  assert.equal(args.includes(SELECTION_SENTINEL), false);
  const published = await runCli(args, environment);
  assert.equal(published.code, 0, published.stderr || published.stdout);
  assert.equal(`${published.stdout}${published.stderr}`.includes(SELECTION_SENTINEL), false);
  const source = await readFile(contextPath, "utf8");
  assert.equal(source.includes(SELECTION_SENTINEL), false);
  const document: unknown = JSON.parse(source);
  assert.ok(isEditorContextDocument(document));
  assert.equal(document.selection, undefined);
  assert.deepEqual(document.cursor, { line: 4, column: 8 });
  return document;
}

test("real publish CLI suppresses selection text while retaining focused metadata", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "choco-pi-phase5-selection-"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const fixture = await createPublishFixture(root);

  const flagDocument = await publishWithoutSelection(
    [...fixture.baseArgs, "--selection-env", "PHASE5_SELECTION", "--no-selection-text"],
    fixture.environment,
    fixture.contextPath,
  );
  assert.deepEqual(flagDocument.buffer, {
    path: fixture.bufferPath,
    language: "TypeScript",
    symbol: "Example.run",
  });
  assert.equal(flagDocument.workspace.root, fixture.workspace);

  const missingSelectionFile = join(root, "must-not-be-read.txt");
  const environmentDocument = await publishWithoutSelection(
    [...fixture.baseArgs, "--selection-file", missingSelectionFile],
    { ...fixture.environment, CHOCO_PI_EDITOR_CONTEXT_NO_SELECTION: "1" },
    fixture.contextPath,
  );
  assert.equal(environmentDocument.buffer?.symbol, "Example.run");
});
