import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { createLSPClient } from "../clients/lsp/client/create-client.ts";
import { CLIENT_CAPABILITIES } from "../clients/lsp/client/constants.ts";
import {
  createFakeLspPair,
  createTempRoot,
  delay,
  lspError,
  startFakeSession,
  type FakeLspPair,
} from "./lsp-client-fake-server.ts";

const location = (uri: string, line: number) => ({
  uri,
  range: { start: { line, character: 0 }, end: { line, character: 4 } },
});

async function failInitialization(
  pair: FakeLspPair,
  serverId: string,
  initializeTimeoutMs?: number,
): Promise<{ error: Error; root: string }> {
  const root = await createTempRoot();
  try {
    await createLSPClient({ serverId, process: pair.lspProcess, root, initializeTimeoutMs });
  } catch (error) {
    assert.ok(error instanceof Error);
    return { error, root };
  } finally {
    pair.close();
    await rm(root, { recursive: true, force: true });
  }
  throw new Error("createLSPClient unexpectedly resolved");
}

test("initialize announces the client identity, then initialized and configuration", async () => {
  const initialization = { python: { analysis: { strict: true } } };
  const session = await startFakeSession({ initialization });
  try {
    const rootUri = pathToFileURL(session.root).href;
    const [initializeParams] = session.server.requestsFor("initialize");
    assert.deepEqual(initializeParams, {
      processId: process.pid,
      rootUri,
      workspaceFolders: [{ name: "workspace", uri: rootUri }],
      capabilities: CLIENT_CAPABILITIES,
      initializationOptions: initialization,
    });
    await session.server.waitForNotifications("workspace/didChangeConfiguration");
    assert.deepEqual(
      session.server.notifications.map((entry) => entry.method),
      ["initialized", "workspace/didChangeConfiguration"],
    );
    assert.deepEqual(session.server.notificationsFor("workspace/didChangeConfiguration"), [
      { settings: initialization },
    ]);
  } finally {
    await session.dispose();
  }
});

test("initialize without initialization options sends no configuration", async () => {
  const session = await startFakeSession();
  try {
    await session.server.waitForNotifications("initialized");
    await delay(20);
    assert.deepEqual(
      session.server.notifications.map((entry) => entry.method),
      ["initialized"],
    );
  } finally {
    await session.dispose();
  }
});

test("negotiated server capabilities are exposed through the client", async () => {
  const session = await startFakeSession({
    launchVariant: "classic",
    capabilities: {
      hoverProvider: true,
      definitionProvider: { workDoneProgress: false },
      referencesProvider: false,
      executeCommandProvider: { commands: ["zeta.run", "alpha.run"] },
      diagnosticProvider: { workspaceDiagnostics: true, interFileDependencies: false },
    },
  });
  try {
    const { client } = session;
    const support = client.getOperationSupport();
    assert.equal(support.hover, true);
    assert.equal(support.definition, true);
    assert.equal(support.references, false);
    assert.equal(support.rename, false);
    assert.deepEqual(client.getWorkspaceDiagnosticsSupport(), {
      advertised: true,
      mode: "pull",
      workspaceDiagnostics: true,
      diagnosticProviderKind: "object",
    });
    assert.deepEqual(client.getRawCapabilityKeys(), [
      "definitionProvider",
      "diagnosticProvider",
      "executeCommandProvider",
      "hoverProvider",
      "referencesProvider",
    ]);
    assert.deepEqual(client.getAdvertisedCommands(), ["zeta.run", "alpha.run"]);
    assert.equal(client.getLaunchVariant(), "classic");
    assert.equal(client.serverId, "fake");
    assert.equal(client.root, session.root);
    assert.equal(client.isAlive(), true);
    assert.equal(client.checkAlive(), undefined);
  } finally {
    await session.dispose();
  }
});

test("a server whose stream closes during initialize fails with startup telemetry", async () => {
  const pair = createFakeLspPair({
    initialize: async () => {
      pair.stderr.write("fatal:\n  missing   runtime\n");
      await delay(20);
      throw new Error("stream closed");
    },
  });
  const { error, root } = await failInitialization(pair, "fake");
  assert.equal(
    error.message,
    "[lsp] fake failed to initialize - stream may have been destroyed. " +
      "The server binary may be missing or crashed immediately. " +
      "Try reinstalling: npm install -g fake-language-server. " +
      `telemetry: pid=0 exitCode=none exitSignal=none closeCode=none closeSignal=none root=${root} ` +
      "stderr=fatal: missing runtime",
  );
  assert.equal(pair.stderr.listenerCount("data"), 0);
  assert.deepEqual(pair.child.receivedSignals, []);
});

test("a clangd startup failure suggests installing clangd and reports empty stderr", async () => {
  const pair = createFakeLspPair({
    initialize: () => {
      throw new Error("connection disposed");
    },
  });
  const { error } = await failInitialization(pair, "cpp");
  assert.match(
    error.message,
    /crashed immediately\. Install clangd \(LLVM\/clang-tools\) and ensure clangd\.exe is on PATH\. telemetry: .* stderr=<empty>$/,
  );
});

test("an initialize timeout rethrows and terminates the server process", async () => {
  const pair = createFakeLspPair({ initialize: () => new Promise(() => {}) });
  const { error } = await failInitialization(pair, "fake", 40);
  assert.equal(error.message, "Timeout after 40ms");
  assert.deepEqual(pair.child.receivedSignals, ["SIGTERM"]);
  assert.equal(pair.stderr.listenerCount("data"), 0);
});

test("an initialize rejection that is not a stream failure propagates unchanged", async () => {
  const pair = createFakeLspPair({ initialize: () => lspError(-32603, "boom") });
  const { error } = await failInitialization(pair, "fake");
  assert.equal(error.message, "boom");
  assert.deepEqual(pair.child.receivedSignals, ["SIGTERM"]);
});

test("stderr after startup is captured and surfaced when the server exits", async () => {
  const session = await startFakeSession();
  try {
    session.stderr.write("first\n");
    session.stderr.write("second\n");
    await delay(10);
    assert.equal(session.client.recentStderr(), "first\nsecond");
    session.child.simulateExit(3, null);
    assert.equal(session.client.processExited(), true);
    assert.equal(
      session.client.checkAlive(),
      "LSP server fake exited with code 3. stderr: first\nsecond",
    );
    assert.equal(session.client.isAlive(), false);
    assert.equal(session.client.wasShutdownIntentional(), false);
    assert.ok((session.client.getExitedAt() ?? 0) > 0);
  } finally {
    await session.dispose();
  }
});

test("stderr captured after startup stays bounded", async () => {
  const session = await startFakeSession();
  try {
    for (let line = 0; line < 150; line++) session.stderr.write(`line ${line}\n`);
    session.stderr.write("x".repeat(100_000));
    await delay(10);
    const captured = session.client.recentStderr(1000);
    assert.ok(captured.length < 100_000);
    assert.ok(captured.includes("line 149"));
    assert.ok(!captured.includes("line 0\n"));
  } finally {
    await session.dispose();
  }
});

test("intentional shutdown sends shutdown and exit, then terminates the process", async () => {
  const session = await startFakeSession();
  try {
    await session.client.shutdown();
    assert.deepEqual(session.server.requestsFor("shutdown"), [{}]);
    await session.server.waitForNotifications("exit");
    assert.deepEqual(session.child.receivedSignals, ["SIGTERM"]);
    assert.equal(session.client.isAlive(), false);
    assert.equal(session.client.wasShutdownIntentional(), true);
    assert.ok((session.client.getExitedAt() ?? 0) > 0);
  } finally {
    await session.dispose();
  }
});

test("navigation requests normalize locations and tolerate empty answers", async () => {
  const session = await startFakeSession();
  try {
    const filePath = await session.writeFile("nav.ts", "const value = 1;\n");
    const uri = session.uriOf(filePath);
    session.server.respond("textDocument/definition", () => location(uri, 1));
    session.server.respond("textDocument/typeDefinition", () => [location(uri, 2)]);
    session.server.respond("textDocument/references", () => [location(uri, 3)]);
    session.server.respond("workspace/symbol", () => [{ name: "value", kind: 13 }]);
    const { client } = session;
    assert.deepEqual(await client.definition(filePath, 0, 6), [location(uri, 1)]);
    assert.deepEqual(await client.typeDefinition(filePath, 0, 6), [location(uri, 2)]);
    assert.deepEqual(await client.declaration(filePath, 0, 6), []);
    assert.deepEqual(await client.implementation(filePath, 0, 6), []);
    assert.deepEqual(await client.references(filePath, 0, 6), [location(uri, 3)]);
    assert.equal(await client.hover(filePath, 0, 6), null);
    assert.equal(await client.signatureHelp(filePath, 0, 6), null);
    assert.deepEqual(await client.documentSymbol(filePath), []);
    assert.deepEqual(await client.workspaceSymbol("value"), [{ name: "value", kind: 13 }]);
    assert.deepEqual(await client.prepareCallHierarchy(filePath, 0, 6), []);
    assert.deepEqual(session.server.requestsFor("textDocument/references"), [
      {
        textDocument: { uri },
        position: { line: 0, character: 6 },
        context: { includeDeclaration: true },
      },
    ]);
  } finally {
    await session.dispose();
  }
});

test("call hierarchy requests forward the item and default to empty lists", async () => {
  const session = await startFakeSession();
  try {
    const { range } = location("file:///f.ts", 0);
    const item = { name: "f", kind: 12, uri: "file:///f.ts", range, selectionRange: range };
    const incoming = [{ from: item, fromRanges: [] }];
    session.server.respond("callHierarchy/incomingCalls", () => incoming);
    assert.deepEqual(await session.client.incomingCalls(item), incoming);
    assert.deepEqual(await session.client.outgoingCalls(item), []);
    assert.deepEqual(session.server.requestsFor("callHierarchy/outgoingCalls"), [{ item }]);
  } finally {
    await session.dispose();
  }
});

test("a content-modified answer is retried once before giving up", async () => {
  const session = await startFakeSession();
  try {
    const filePath = await session.writeFile("retry.ts", "x\n");
    const uri = session.uriOf(filePath);
    let calls = 0;
    session.server.respond("textDocument/definition", () => {
      calls++;
      return calls === 1 ? lspError(-32801, "content modified") : location(uri, 0);
    });
    assert.deepEqual(await session.client.definition(filePath, 0, 0), [location(uri, 0)]);
    session.server.respond("textDocument/hover", () => lspError(-32801, "content modified"));
    assert.equal(await session.client.hover(filePath, 0, 0), null);
    assert.equal(session.server.requestsFor("textDocument/hover").length, 2);
    session.server.respond("textDocument/references", () => lspError(-32800, "cancelled"));
    assert.deepEqual(await session.client.references(filePath, 0, 0), []);
    assert.equal(session.server.requestsFor("textDocument/references").length, 1);
    session.server.respond("workspace/symbol", () => lspError(-32603, "internal failure"));
    await assert.rejects(session.client.workspaceSymbol("x"), /internal failure/);
    assert.equal(session.client.isBusy?.(), false);
  } finally {
    await session.dispose();
  }
});

test("codeAction sends the merged diagnostics and drops malformed actions", async () => {
  const session = await startFakeSession();
  try {
    const filePath = await session.writeFile("act.ts", "let a = 1;\n");
    const uri = session.uriOf(filePath);
    session.server.respond("textDocument/codeAction", () => [
      { title: "Fix it", kind: "quickfix" },
      { kind: "quickfix" },
      "not an action",
    ]);
    const actions = await session.client.codeAction(filePath, 0, 0, 0, 3);
    assert.deepEqual(actions, [{ title: "Fix it", kind: "quickfix" }]);
    assert.deepEqual(session.server.requestsFor("textDocument/codeAction"), [
      {
        textDocument: { uri },
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
        context: { diagnostics: [] },
      },
    ]);
  } finally {
    await session.dispose();
  }
});

test("rename and willRenameFiles return parsed edits or null", async () => {
  const session = await startFakeSession();
  try {
    const filePath = await session.writeFile("ren.ts", "let a = 1;\n");
    const uri = session.uriOf(filePath);
    const edit = { changes: { [uri]: [{ range: location(uri, 0).range, newText: "b" }] } };
    session.server.respond("textDocument/rename", () => edit);
    assert.deepEqual(await session.client.rename(filePath, 0, 4, "b"), edit);
    assert.equal(await session.client.willRenameFiles(filePath, `${filePath}.new`), null);
    assert.deepEqual(session.server.requestsFor("workspace/willRenameFiles"), [
      { files: [{ oldUri: uri, newUri: pathToFileURL(`${filePath}.new`).href }] },
    ]);
    await session.client.didRenameFiles(filePath, `${filePath}.new`, "file:///old", undefined);
    assert.deepEqual(await session.server.waitForNotifications("workspace/didRenameFiles"), [
      { files: [{ oldUri: "file:///old", newUri: pathToFileURL(`${filePath}.new`).href }] },
    ]);
  } finally {
    await session.dispose();
  }
});
