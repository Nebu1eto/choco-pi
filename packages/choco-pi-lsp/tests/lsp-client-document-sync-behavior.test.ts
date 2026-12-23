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

test("an edit during the first open reaches the server after the open", () =>
  withSession({}, async (session) => {
    const filePath = await session.writeFile("quick.ts", "old\n");
    await Promise.all([
      session.client.notify.open(filePath, "old\n", "typescript"),
      session.client.notify.open(filePath, "new\n", "typescript"),
    ]);
    await session.server.waitForNotifications("textDocument/didChange");
    const uri = session.uriOf(filePath);
    assert.deepEqual(syncMethods(session), ["textDocument/didOpen", "textDocument/didChange"]);
    assert.deepEqual(session.server.notificationsFor("textDocument/didOpen"), [
      { textDocument: { uri, languageId: "typescript", version: 0, text: "old\n" } },
    ]);
    assert.deepEqual(session.server.notificationsFor("textDocument/didChange"), [
      { textDocument: { uri, version: 1 }, contentChanges: [{ text: "new\n" }] },
    ]);
  }));

test("a change during the first open updates that open instead of opening again", () =>
  withSession({}, async (session) => {
    const filePath = await session.writeFile("overlap.ts", "old\n");
    await Promise.all([
      session.client.notify.open(filePath, "old\n", "typescript"),
      session.client.notify.change(filePath, "new\n"),
    ]);
    await delay(20);
    const uri = session.uriOf(filePath);
    assert.deepEqual(syncMethods(session), ["textDocument/didOpen", "textDocument/didChange"]);
    assert.deepEqual(session.server.notificationsFor("textDocument/didOpen"), [
      { textDocument: { uri, languageId: "typescript", version: 0, text: "old\n" } },
    ]);
    assert.deepEqual(session.server.notificationsFor("textDocument/didChange"), [
      { textDocument: { uri, version: 1 }, contentChanges: [{ text: "new\n" }] },
    ]);
  }));

test("overlapping changes to an unopened document open it once as plaintext", () =>
  withSession({}, async (session) => {
    const filePath = await session.writeFile("twice.txt", "1\n");
    await Promise.all([
      session.client.notify.change(filePath, "1\n"),
      session.client.notify.change(filePath, "2\n"),
    ]);
    await delay(20);
    const uri = session.uriOf(filePath);
    assert.deepEqual(syncMethods(session), ["textDocument/didOpen", "textDocument/didChange"]);
    assert.deepEqual(session.server.notificationsFor("textDocument/didOpen"), [
      { textDocument: { uri, languageId: "plaintext", version: 0, text: "1\n" } },
    ]);
    assert.deepEqual(session.server.notificationsFor("textDocument/didChange"), [
      { textDocument: { uri, version: 1 }, contentChanges: [{ text: "2\n" }] },
    ]);
  }));

test("a client shut down during an open or change keeps no document open", () =>
  withSession({}, async (session) => {
    const opened = await session.writeFile("dying.ts", "d\n");
    const changed = await session.writeFile("dying.txt", "d\n");
    await Promise.all([
      session.client.notify.open(opened, "d\n", "typescript"),
      session.client.notify.change(opened, "e\n"),
      session.client.notify.change(changed, "d\n"),
      session.client.shutdown({ fast: true }),
    ]);
    assert.equal(session.client.isDocumentOpen(opened), false);
    assert.equal(session.client.isDocumentOpen(changed), false);
  }));

test("overlapping resyncs and changes on a reopening server keep one ordered history", () =>
  withSession({ serverId: "opengrep" }, async (session) => {
    const filePath = await session.writeFile("ordered.ts", "abc");
    await Promise.all([
      session.client.notify.open(filePath, "abc", "typescript"),
      session.client.notify.open(filePath, "def", "typescript"),
      session.client.notify.change(filePath, "ghi"),
      session.client.notify.open(filePath, "jkl", "typescript"),
    ]);
    await delay(20);
    const uri = session.uriOf(filePath);
    assert.deepEqual(syncMethods(session), [
      "textDocument/didOpen",
      "textDocument/didClose",
      "textDocument/didOpen",
      "textDocument/didChange",
      "textDocument/didClose",
      "textDocument/didOpen",
    ]);
    assert.deepEqual(session.server.notificationsFor("textDocument/didOpen"), [
      { textDocument: { uri, languageId: "typescript", version: 0, text: "abc" } },
      { textDocument: { uri, languageId: "typescript", version: 1, text: "def" } },
      { textDocument: { uri, languageId: "typescript", version: 3, text: "jkl" } },
    ]);
    assert.deepEqual(session.server.notificationsFor("textDocument/didChange"), [
      { textDocument: { uri, version: 2 }, contentChanges: [{ text: "ghi" }] },
    ]);
  }));

test("an incremental change overlapping a reopen replaces the reopened text", () =>
  withSession({ capabilities: { textDocumentSync: 2 } }, async (session) => {
    const filePath = await session.writeFile("again.ts", "a");
    await session.client.notify.open(filePath, "a", "typescript");
    await session.client.closeDocument(filePath);
    await Promise.all([
      session.client.notify.open(filePath, "abc", "typescript"),
      session.client.notify.change(filePath, "ghi"),
      session.client.notify.change(filePath, "jk\nl"),
    ]);
    await delay(20);
    const start = { line: 0, character: 0 };
    const range = { start, end: { line: 0, character: 3 } };
    const uri = session.uriOf(filePath);
    assert.deepEqual(session.server.notificationsFor("textDocument/didChange"), [
      { textDocument: { uri, version: 1 }, contentChanges: [{ range, text: "ghi" }] },
      { textDocument: { uri, version: 2 }, contentChanges: [{ range, text: "jk\nl" }] },
    ]);
  }));

test("a close overlapping the first open leaves the document closed", () =>
  withSession({}, async (session) => {
    const filePath = await session.writeFile("brief.ts", "b\n");
    await Promise.all([
      session.client.notify.open(filePath, "b\n", "typescript"),
      session.client.closeDocument(filePath),
    ]);
    await delay(20);
    assert.deepEqual(syncMethods(session), ["textDocument/didOpen", "textDocument/didClose"]);
    assert.equal(session.client.isDocumentOpen(filePath), false);
  }));

test("content the server never received is sent in full by the next update", (t) =>
  withSession({ capabilities: { textDocumentSync: 2 } }, async (session) => {
    const filePath = await session.writeFile("lost.ts", "abc");
    const uri = session.uriOf(filePath);
    const { connection } = session.client;
    const sending = t.mock.method(connection, "sendNotification");
    const failNextSend = (): void => {
      sending.mock.mockImplementationOnce(() => Promise.reject(new Error("stream write failed")));
    };

    failNextSend();
    await session.client.notify.open(filePath, "abc", "typescript", false, true);
    assert.equal(session.client.isDocumentOpen(filePath), false);
    await session.client.notify.open(filePath, "abcd", "typescript", false, true);
    failNextSend();
    await session.client.notify.change(filePath, "lost text");
    await session.client.notify.change(filePath, "kept");
    await session.server.waitForNotifications("textDocument/didChange");

    assert.deepEqual(session.server.notificationsFor("textDocument/didOpen"), [
      { textDocument: { uri, languageId: "typescript", version: 0, text: "abcd" } },
    ]);
    assert.deepEqual(session.server.notificationsFor("textDocument/didChange"), [
      { textDocument: { uri, version: 2 }, contentChanges: [{ text: "kept" }] },
    ]);
  }));

test("a failed open leaves a later open of the same document intact", (t) =>
  withSession({ capabilities: { textDocumentSync: 2 } }, async (session) => {
    const filePath = await session.writeFile("twice.ts", "second");
    const uri = session.uriOf(filePath);
    const sending = t.mock.method(session.client.connection, "sendNotification");
    sending.mock.mockImplementationOnce(() => Promise.reject(new Error("stream write failed")));
    await Promise.all([
      session.client.notify.open(filePath, "first", "typescript", false, true),
      session.client.closeDocument(filePath),
      session.client.notify.open(filePath, "second", "typescript", false, true),
    ]);
    assert.equal(session.client.isDocumentOpen(filePath), true);
    await session.client.notify.open(filePath, "third", "typescript", false, true);
    await delay(20);

    assert.deepEqual(session.server.notificationsFor("textDocument/didOpen"), [
      { textDocument: { uri, languageId: "typescript", version: 0, text: "second" } },
    ]);
    const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } };
    assert.deepEqual(session.server.notificationsFor("textDocument/didChange"), [
      { textDocument: { uri, version: 1 }, contentChanges: [{ range, text: "third" }] },
    ]);
  }));

test("an incremental change issued on lost text is followed by a full-text change", (t) =>
  withSession({ capabilities: { textDocumentSync: 2 } }, async (session) => {
    const filePath = await session.writeFile("based.ts", "abc");
    await session.client.notify.open(filePath, "abc", "typescript", false, true);
    const sending = t.mock.method(session.client.connection, "sendNotification");
    sending.mock.mockImplementationOnce(() => Promise.reject(new Error("stream write failed")));
    await Promise.all([
      session.client.notify.change(filePath, "x"),
      session.client.notify.change(filePath, "on lost text"),
    ]);
    await session.client.notify.change(filePath, "healed");
    await session.server.waitForNotifications("textDocument/didChange", 2);
    assert.deepEqual(session.server.notificationsFor("textDocument/didChange")[1], {
      textDocument: { uri: session.uriOf(filePath), version: 3 },
      contentChanges: [{ text: "healed" }],
    });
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
