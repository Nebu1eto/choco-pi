import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, stat } from "node:fs/promises";
import * as net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { _resetWarmAttachForTests, configureWarmAttach } from "../clients/warm-attach.ts";
import {
  diagnosticsIpcEndpoint,
  diagnosticsIpcPathForCwd,
  preparePrivateSocketDirectory,
} from "../clients/mcp/warm-socket-path.ts";

const LARGEST_LINUX_PID = 4194304;

function socketPathLimitBytes(): number {
  return process.platform === "linux" ? 107 : 103;
}

function listenOn(endpoint: string): Promise<net.Server> {
  const server = net.createServer();
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(endpoint, () => {
      resolve(server);
    });
  });
}

function closeServer(server: net.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => {
      resolve();
    });
  });
}

test(
  "warm diagnostics endpoint under the default tmpdir fits the unix socket path limit and listens",
  { skip: process.platform === "win32" },
  async (t) => {
    const endpoint = diagnosticsIpcPathForCwd("/workspace/project", LARGEST_LINUX_PID);
    assert.ok(Buffer.byteLength(endpoint) <= socketPathLimitBytes(), endpoint);
    const server = await listenOn(endpoint);
    t.after(() => closeServer(server));
    assert.equal(server.address(), endpoint);
  },
);

test(
  "warm diagnostics endpoint falls back to a short per-user directory when tmpdir is too long",
  { skip: process.platform === "win32" },
  () => {
    const longTmp = path.join("/var", "x".repeat(120));
    const endpoint = diagnosticsIpcEndpoint("/workspace/project", LARGEST_LINUX_PID, longTmp);
    assert.equal(endpoint.privateDirectory, `/tmp/cpl-${process.getuid?.()}`);
    assert.equal(path.dirname(endpoint.path), endpoint.privateDirectory);
    assert.ok(Buffer.byteLength(endpoint.path) <= socketPathLimitBytes(), endpoint.path);
    assert.equal(
      path.basename(endpoint.path),
      path.basename(diagnosticsIpcEndpoint("/workspace/project", LARGEST_LINUX_PID, tmpdir()).path),
    );
  },
);

test("warm diagnostics endpoints differ per workspace and per pid", () => {
  const base = diagnosticsIpcPathForCwd("/workspace/a", 4242);
  assert.notEqual(base, diagnosticsIpcPathForCwd("/workspace/b", 4242));
  assert.notEqual(base, diagnosticsIpcPathForCwd("/workspace/a", 4243));
  assert.equal(base, diagnosticsIpcPathForCwd("/workspace/a", 4242));
});

test(
  "private socket directory is created owner-only and group-accessible ones are refused",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), "cpl-test-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const fresh = path.join(root, "fresh");
    assert.equal(await preparePrivateSocketDirectory(fresh), true);
    assert.equal((await stat(fresh)).mode & 0o777, 0o700);
    assert.equal(await preparePrivateSocketDirectory(fresh), true);
    await chmod(fresh, 0o755);
    assert.equal(await preparePrivateSocketDirectory(fresh), false);
  },
);

function exchangeLine(endpoint: string, line: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let received = "";
    const socket = net.createConnection(endpoint, () => {
      socket.write(`${line}\n`);
    });
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      received += String(chunk);
    });
    socket.on("end", () => {
      resolve(received);
    });
    socket.on("error", reject);
  });
}

async function exchangeLineWhenListening(endpoint: string, line: string): Promise<string> {
  const deadline = Date.now() + 2000;
  for (;;) {
    try {
      return await exchangeLine(endpoint, line);
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}

test("warm attach server listens on the endpoint clients compute under the default tmpdir", async (t) => {
  const previous = process.env.CHOCO_PI_LSP_WARM_ATTACH;
  process.env.CHOCO_PI_LSP_WARM_ATTACH = "1";
  t.after(() => {
    _resetWarmAttachForTests();
    if (previous === undefined) delete process.env.CHOCO_PI_LSP_WARM_ATTACH;
    else process.env.CHOCO_PI_LSP_WARM_ATTACH = previous;
  });
  const cwd = path.resolve("/workspace/warm-attach-endpoint");
  await configureWarmAttach(cwd);
  const reply = await exchangeLineWhenListening(diagnosticsIpcPathForCwd(cwd, process.pid), "{}");
  assert.deepEqual(JSON.parse(reply), { error: "schema mismatch" });
});
