import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import * as net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  requestWarmCodeActions,
  WARM_DIAGNOSTICS_SCHEMA_VERSION,
  type WarmCodeActionsResponse,
} from "../clients/mcp/ipc.ts";
import { diagnosticsIpcPathForCwd } from "../clients/mcp/warm-socket-path.ts";

const CONTENT_HASH = "content-hash";
const INCUMBENT_PID = 424242;

function serveOneReply(
  endpoint: string,
  reply: { result: WarmCodeActionsResponse },
): Promise<net.Server> {
  const server = net.createServer((socket) => {
    socket.setEncoding("utf8");
    socket.once("data", () => {
      socket.end(`${JSON.stringify(reply)}\n`);
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(endpoint, () => {
      resolve(server);
    });
  });
}

async function useShortSocketTmpdir(t: test.TestContext): Promise<string> {
  if (process.platform === "win32") return tmpdir();
  const shortTmp = await realpath(await mkdtemp("/tmp/cpw-"));
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = shortTmp;
  t.after(async () => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    await rm(shortTmp, { recursive: true, force: true });
  });
  return shortTmp;
}

test("warm code actions accept a quick fix whose diagnostic omits severity", async (t) => {
  const cwd = await useShortSocketTmpdir(t);
  const endpoint = diagnosticsIpcPathForCwd(cwd, INCUMBENT_PID);
  const action = {
    title: "Remove unused import",
    kind: "quickfix",
    diagnostics: [
      {
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
        message: "x",
      },
    ],
  };
  const server = await serveOneReply(endpoint, {
    result: {
      route: "code-actions",
      version: WARM_DIAGNOSTICS_SCHEMA_VERSION,
      contentHash: CONTENT_HASH,
      servedAt: Date.now(),
      actions: [[action]],
    },
  });
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  );

  const result = await requestWarmCodeActions(
    cwd,
    INCUMBENT_PID,
    path.join(cwd, "index.ts"),
    CONTENT_HASH,
    [{ start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }],
    5000,
  );

  assert.equal(result.available, true);
  assert.deepEqual(result.available ? result.response.actions : undefined, [[action]]);
});
