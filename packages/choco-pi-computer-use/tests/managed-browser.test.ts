import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { executeFind, executeLaunchBrowser, shutdownComputerUseSession } from "../src/bridge.ts";
import { endComputerUseSession, sessionKeyOf } from "../src/bridge/state-store.ts";
import { replaceCdpTransportForTest, type CdpTransport } from "../src/cdp.ts";
import { isJsonObject } from "../src/json.ts";
import { platformBackendForRuntime, replacePlatformBackendForTest } from "../src/platform/index.ts";
import { createTestExtensionContext } from "./helpers/extension-context.ts";

const BROWSER_ENV = [
  "PI_CODING_AGENT_DIR",
  "PI_COMPUTER_USE_CDP_PORT",
  "PI_COMPUTER_USE_CHROME_EXECUTABLE",
  "PI_COMPUTER_USE_HELIUM_EXECUTABLE",
];

const STAND_IN_BROWSER = `#!${process.execPath}
const { createServer } = require("node:http");
const port = process.argv.find((arg) => arg.startsWith("--remote-debugging-port=")).split("=")[1];
createServer((req, res) => {
  const page = { id: "page-" + port, type: "page", title: "Page " + port, url: "about:blank",
    webSocketDebuggerUrl: "ws://127.0.0.1:" + port + "/devtools/page/page-" + port };
  res.end(JSON.stringify(req.url === "/json/list" ? [page] : { pid: process.pid }));
}).listen(Number(port), "127.0.0.1");
`;

function standInTransport(): CdpTransport {
  const transport: CdpTransport = {
    readyState: WebSocket.OPEN,
    onopen: null,
    onclose: null,
    onerror: null,
    onmessage: null,
    close() {},
    send(data) {
      const command: unknown = JSON.parse(data);
      assert.ok(isJsonObject(command));
      const result = command.method === "Accessibility.getFullAXTree" ? { nodes: [] } : {};
      queueMicrotask(() =>
        transport.onmessage?.(
          new MessageEvent("message", { data: JSON.stringify({ id: command.id, result }) }),
        ),
      );
    },
  };
  queueMicrotask(() => transport.onopen?.(new Event("open")));
  return transport;
}

async function browserScratch(t: TestContext): Promise<string> {
  const scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), "cu-managed-browser-")));
  const saved = BROWSER_ENV.map((name): [string, string | undefined] => [name, process.env[name]]);
  for (const name of BROWSER_ENV) delete process.env[name];
  process.env.PI_CODING_AGENT_DIR = path.join(scratch, "agent");
  const restoreTransport = replaceCdpTransportForTest(standInTransport);
  const restoreBackend = replacePlatformBackendForTest({
    ...platformBackendForRuntime("darwin"),
    ensureReady: (_ctx, state) => Promise.resolve(state),
    listApps: () => Promise.resolve([]),
    listRoots: () => Promise.resolve([]),
    shutdown: () => Promise.resolve(),
  });
  t.after(async () => {
    await shutdownComputerUseSession();
    restoreBackend();
    restoreTransport();
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(scratch, { recursive: true, force: true });
  });
  return scratch;
}

function useBrowserExecutable(executable: string): void {
  process.env.PI_COMPUTER_USE_CHROME_EXECUTABLE = executable;
  process.env.PI_COMPUTER_USE_HELIUM_EXECUTABLE = executable;
}

async function writeExecutable(file: string, content: string): Promise<string> {
  await writeFile(file, content);
  await chmod(file, 0o755);
  return file;
}

function launch(ctx: ExtensionContext) {
  return executeLaunchBrowser("launch", {}, new AbortController().signal, undefined, ctx);
}

async function visiblePagePorts(ctx: ExtensionContext): Promise<string[]> {
  const found = await executeFind("find", {}, new AbortController().signal, undefined, ctx);
  return [...new Set(JSON.stringify(found.content).match(/Page \d+/g) ?? [])].map((page) =>
    page.slice("Page ".length),
  );
}

async function answers(port: string): Promise<boolean> {
  try {
    return (await fetch(`http://127.0.0.1:${port}/json/version`)).ok;
  } catch {
    return false;
  }
}

async function stopsAnswering(port: string): Promise<boolean> {
  const deadline = Date.now() + 10_000;
  while (await answers(port)) {
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return true;
}

test("a browser path that is a directory is refused before launch", async (t) => {
  const scratch = await browserScratch(t);
  const bundle = path.join(scratch, "Browser.app");
  await mkdir(bundle);
  useBrowserExecutable(bundle);
  const ctx = await createTestExtensionContext(scratch);
  await assert.rejects(launch(ctx), /was not found or is not executable: .*Browser\.app/);
});

test("a browser that cannot start fails the launch and keeps the running one", async (t) => {
  const scratch = await browserScratch(t);
  const ctx = await createTestExtensionContext(scratch);
  useBrowserExecutable(await writeExecutable(path.join(scratch, "browser"), STAND_IN_BROWSER));
  await launch(ctx);
  const running = await visiblePagePorts(ctx);
  assert.equal(running.length, 1);

  useBrowserExecutable(
    await writeExecutable(path.join(scratch, "broken"), "#!/nonexistent/interpreter\n"),
  );
  await assert.rejects(launch(ctx), /could not be started/);
  assert.deepEqual(await visiblePagePorts(ctx), running);
});

test("each session keeps its own browser port until it ends", async (t) => {
  const scratch = await browserScratch(t);
  useBrowserExecutable(await writeExecutable(path.join(scratch, "browser"), STAND_IN_BROWSER));
  const first = await createTestExtensionContext(scratch);
  const second = await createTestExtensionContext(scratch);
  await launch(first);
  const [firstPort] = await visiblePagePorts(first);
  await launch(second);
  const [secondPort] = await visiblePagePorts(second);
  assert.ok(firstPort !== undefined && secondPort !== undefined);
  assert.notEqual(firstPort, secondPort);
  assert.deepEqual(await visiblePagePorts(first), [firstPort]);
  assert.equal(process.env.PI_COMPUTER_USE_CDP_PORT, undefined);

  await endComputerUseSession(sessionKeyOf(second));
  assert.equal(await stopsAnswering(secondPort), true, "the ended session's browser stopped");
  assert.deepEqual(await visiblePagePorts(first), [firstPort]);
});
