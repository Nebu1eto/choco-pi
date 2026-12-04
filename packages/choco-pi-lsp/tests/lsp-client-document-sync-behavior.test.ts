import assert from "node:assert/strict";
import test from "node:test";
import { delay, startFakeSession, type FakeSession } from "./lsp-client-fake-server.ts";

async function withSession(
  options: Parameters<typeof startFakeSession>[0],
  scenario: (session: FakeSession) => Promise<void>,
): Promise<void> {
  const session = await startFakeSession(options);
  try {
    await scenario(session);
  } finally {
    await session.dispose();
  }
}

function syncMethods(session: FakeSession): string[] {
  return session.server.notifications
    .map((entry) => entry.method)
    .filter((method) => method.startsWith("textDocument/"));
}

test("opening a document announces it and reports the file as changed or created", () =>
  withSession({}, async (session) => {
    const existing = await session.writeFile("e.ts", "e\n");
    const missing = `${session.root}/new.ts`;
    await session.client.notify.open(existing, "e\n", "typescript");
    await session.client.notify.open(missing, "n\n", "typescript");
    await session.client.notify.open(`${session.root}/quiet.ts`, "q\n", "typescript", false, true);
    assert.deepEqual(session.server.notificationsFor("textDocument/didOpen")[0], {
      textDocument: {
        uri: session.uriOf(existing),
        languageId: "typescript",
        version: 0,
        text: "e\n",
      },
    });
    assert.deepEqual(await session.server.waitForNotifications("workspace/didChangeWatchedFiles"), [
      {
        changes: [
          { uri: session.uriOf(existing), type: 2 },
          { uri: session.uriOf(missing), type: 1 },
        ],
      },
    ]);
    assert.equal(session.client.isDocumentOpen(existing), true);
    assert.equal(session.client.getDocumentUri(existing), session.uriOf(existing));
  }));

test("re-opening an open document sends a versioned full change", () =>
  withSession({}, async (session) => {
    const filePath = await session.writeFile("r.ts", "1\n");
    await session.client.notify.open(filePath, "1\n", "typescript");
    await session.client.notify.open(filePath, "2\n", "typescript");
    await session.client.notify.change(filePath, "3\n");
    const uri = session.uriOf(filePath);
    assert.deepEqual(await session.server.waitForNotifications("textDocument/didChange", 2), [
      { textDocument: { uri, version: 1 }, contentChanges: [{ text: "2\n" }] },
      { textDocument: { uri, version: 2 }, contentChanges: [{ text: "3\n" }] },
    ]);
  }));

test("servers that reopen on resync get a close and a fresh open", () =>
  withSession({ serverId: "opengrep" }, async (session) => {
    const filePath = await session.writeFile("o.ts", "1\n");
    await session.client.notify.open(filePath, "1\n", "typescript");
    await session.client.notify.open(filePath, "2\n", "typescript");
    await session.server.waitForNotifications("textDocument/didOpen", 2);
    assert.deepEqual(syncMethods(session), [
      "textDocument/didOpen",
      "textDocument/didClose",
      "textDocument/didOpen",
    ]);
    assert.deepEqual(session.server.notificationsFor("textDocument/didOpen")[1], {
      textDocument: {
        uri: session.uriOf(filePath),
        languageId: "typescript",
        version: 1,
        text: "2\n",
      },
    });
    assert.equal(session.client.isDocumentOpen(filePath), true);
  }));

test("changing an unopened document opens it as plaintext", () =>
  withSession({}, async (session) => {
    const filePath = await session.writeFile("p.txt", "p\n");
    await session.client.notify.change(filePath, "p\n");
    assert.deepEqual(await session.server.waitForNotifications("textDocument/didOpen"), [
      {
        textDocument: {
          uri: session.uriOf(filePath),
          languageId: "plaintext",
          version: 0,
          text: "p\n",
        },
      },
    ]);
    assert.equal(session.client.isDocumentOpen(filePath), true);
  }));

test("incremental sync replaces the previous text range", () =>
  withSession({ capabilities: { textDocumentSync: 2 } }, async (session) => {
    const filePath = await session.writeFile("i.ts", "ab\ncd");
    await session.client.notify.open(filePath, "ab\ncd", "typescript");
    await session.client.notify.change(filePath, "xyz");
    assert.deepEqual(await session.server.waitForNotifications("textDocument/didChange"), [
      {
        textDocument: { uri: session.uriOf(filePath), version: 1 },
        contentChanges: [
          {
            range: { start: { line: 0, character: 0 }, end: { line: 1, character: 2 } },
            text: "xyz",
          },
        ],
      },
    ]);
  }));

test("closing a document notifies once and external changes are forwarded", () =>
  withSession({}, async (session) => {
    const filePath = await session.writeFile("c.ts", "c\n");
    await session.client.notify.open(filePath, "c\n", "typescript", false, true);
    await session.client.closeDocument(filePath);
    await session.client.closeDocument(filePath);
    session.client.notify.watchedFileChange(filePath, 3);
    assert.deepEqual(await session.server.waitForNotifications("workspace/didChangeWatchedFiles"), [
      { changes: [{ uri: session.uriOf(filePath), type: 3 }] },
    ]);
    await delay(10);
    assert.deepEqual(session.server.notificationsFor("textDocument/didClose"), [
      { textDocument: { uri: session.uriOf(filePath) } },
    ]);
    assert.equal(session.client.isDocumentOpen(filePath), false);
  }));
