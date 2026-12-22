import assert from "node:assert/strict";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { hashDiagnosticContent } from "../clients/lsp/diagnostic-binding.ts";
import type { LSPDiagnostic } from "../clients/lsp/client/types.ts";
import {
  delay,
  latencyRecords,
  startFakeSession,
  waitUntil,
  type FakeSession,
} from "./lsp-client-fake-server.ts";
import { elapsedMs, fastestAttempt } from "./timing-support.ts";

function diagnostic(message: string, line = 0): LSPDiagnostic {
  return {
    severity: 1,
    message,
    range: { start: { line, character: 0 }, end: { line, character: 1 } },
  };
}

async function publish(
  session: FakeSession,
  filePath: string,
  diagnostics: LSPDiagnostic[],
  version?: number,
): Promise<void> {
  await session.server.connection.sendNotification("textDocument/publishDiagnostics", {
    uri: session.uriOf(filePath),
    diagnostics,
    ...(version !== undefined && { version }),
  });
}

async function waitForMessages(session: FakeSession, filePath: string, messages: string[]) {
  await waitUntil(
    () =>
      JSON.stringify(session.client.getDiagnostics(filePath).map((d) => d.message)) ===
      JSON.stringify(messages),
    `diagnostics ${messages.join(",")}`,
  );
}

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

test("debounced push diagnostics keep only the latest publication", () =>
  withSession({}, async (session) => {
    const filePath = await session.writeFile("a.ts", "a\n");
    await publish(session, filePath, [diagnostic("first")]);
    await publish(session, filePath, [diagnostic("second"), diagnostic("third", 1)]);
    await delay(40);
    assert.deepEqual(session.client.getDiagnostics(filePath), []);
    await waitForMessages(session, filePath, ["second", "third"]);
    assert.equal(session.client.diagnosticsVersion, 1);
    assert.equal(session.client.getDiagnosticsVersionForPath(filePath), 1);
    assert.equal(session.client.getDiagnosticBinding(filePath), undefined);
  }));

test("seed-first-push servers store the first publication at once", () =>
  withSession({ serverId: "python" }, async (session) => {
    const filePath = await session.writeFile("a.py", "a\n");
    await publish(session, filePath, [diagnostic("seed")]);
    await waitForMessages(session, filePath, ["seed"]);
    assert.equal(session.client.diagnosticsVersion, 1);
    await publish(session, filePath, [diagnostic("later")]);
    await waitForMessages(session, filePath, ["later"]);
    assert.equal(session.client.diagnosticsVersion, 2);
  }));

test("versioned publications bind to the sent content and drop superseded pushes", () =>
  withSession({}, async (session) => {
    const filePath = await session.writeFile("b.ts", "one\n");
    await session.client.notify.open(filePath, "one\n", "typescript");
    await session.client.notify.change(filePath, "two\n");
    await publish(session, filePath, [diagnostic("stale")], 0);
    await delay(220);
    assert.deepEqual(session.client.getDiagnostics(filePath), []);
    await publish(session, filePath, [diagnostic("fresh")], 1);
    await waitForMessages(session, filePath, ["fresh"]);
    assert.deepEqual(session.client.getDiagnosticBinding(filePath), {
      version: 1,
      contentHash: hashDiagnosticContent("two\n"),
    });
  }));

test("publications for closed documents are ignored", () =>
  withSession({ serverId: "python" }, async (session) => {
    const filePath = await session.writeFile("c.py", "c\n");
    await session.client.notify.open(filePath, "c\n", "python");
    await session.client.closeDocument(filePath);
    assert.equal(session.client.isDocumentOpen(filePath), false);
    await publish(session, filePath, [diagnostic("ignored")]);
    await delay(60);
    assert.deepEqual(session.client.getDiagnostics(filePath), []);
    assert.equal(session.client.diagnosticsVersion, 0);
  }));

test("waitForDiagnostics resolves on a fresh push or after its timeout", () =>
  withSession({ serverId: "python" }, async (session) => {
    const filePath = await session.writeFile("d.py", "d\n");
    const startedAt = Date.now();
    await session.client.waitForDiagnostics(filePath, 60);
    assert.ok(Date.now() - startedAt >= 55);
    const waiting = session.client.waitForDiagnostics(filePath, 3000, { minVersion: 0 });
    await publish(session, filePath, [diagnostic("pushed")]);
    await waiting;
    assert.deepEqual(
      session.client.getDiagnostics(filePath).map((d) => d.message),
      ["pushed"],
    );
    const already = await fastestAttempt(1000, () =>
      elapsedMs(() => session.client.waitForDiagnostics(filePath, 3000)),
    );
    assert.ok(already < 1000);
  }));

test("diagnostic snapshots, tracked paths and pruning cover every stored path", () =>
  withSession({ serverId: "python" }, async (session) => {
    const keep = await session.writeFile("keep.py", "k\n");
    const drop = await session.writeFile("drop.py", "d\n");
    await publish(session, keep, [diagnostic("keep")]);
    await publish(session, drop, [diagnostic("drop")]);
    await waitForMessages(session, drop, ["drop"]);
    const all = session.client.getAllDiagnostics();
    assert.deepEqual([...all.keys()].sort(), [drop, keep].sort());
    assert.deepEqual(
      all.get(keep)?.diags.map((d) => d.message),
      ["keep"],
    );
    assert.ok((all.get(keep)?.ts ?? 0) > 0);
    assert.deepEqual(session.client.getTrackedDiagnosticPaths().sort(), [drop, keep].sort());
    const removed = session.client.pruneDiagnostics((filePath, ts, diags) => {
      assert.ok(ts > 0);
      return filePath === drop && diags.length === 1;
    });
    assert.equal(removed, 1);
    assert.deepEqual(session.client.getTrackedDiagnosticPaths(), [keep]);
  }));

test("server requests for folders, configuration, progress and unsolicited edits", () =>
  withSession({ initialization: { a: { b: 7 } } }, async (session) => {
    const server = session.server.connection;
    assert.deepEqual(await server.sendRequest("workspace/workspaceFolders"), [
      { name: "workspace", uri: pathToFileURL(session.root).href },
    ]);
    assert.deepEqual(
      await server.sendRequest("workspace/configuration", {
        items: [{ section: "a.b" }, { section: "a.missing" }, {}],
      }),
      [7, null, { a: { b: 7 } }],
    );
    assert.equal(await server.sendRequest("window/workDoneProgress/create", {}), null);
    assert.deepEqual(await server.sendRequest("workspace/applyEdit", { edit: { changes: {} } }), {
      applied: false,
      failureReason: "edit not solicited",
    });
  }));

test("dynamic registrations update commands, operations and pull support", () =>
  withSession({}, async (session) => {
    const server = session.server.connection;
    await server.sendRequest("client/registerCapability", {
      registrations: [
        {
          id: "cmd",
          method: "workspace/executeCommand",
          registerOptions: { commands: ["x.run", 3] },
        },
        { id: "hover", method: "textDocument/hover" },
        { id: "pull", method: "textDocument/diagnostic", registerOptions: { identifier: "lint" } },
      ],
    });
    assert.deepEqual(session.client.getAdvertisedCommands(), ["x.run"]);
    assert.equal(session.client.getOperationSupport().hover, true);
    assert.deepEqual(session.client.getWorkspaceDiagnosticsSupport(), {
      advertised: true,
      mode: "pull",
      workspaceDiagnostics: false,
      diagnosticProviderKind: "dynamic",
    });
    await server.sendRequest("client/unregisterCapability", {
      unregisterations: [{ id: "pull" }, { id: "unknown" }],
    });
    assert.deepEqual(session.client.getWorkspaceDiagnosticsSupport(), {
      advertised: false,
      mode: "push-only",
      workspaceDiagnostics: false,
      diagnosticProviderKind: "none",
    });
    assert.equal(session.client.getOperationSupport().hover, true);
  }));

test("workspace diagnostics registration enables workspace pulls", () =>
  withSession({}, async (session) => {
    await session.server.connection.sendRequest("client/registerCapability", {
      registrations: [
        {
          id: "w",
          method: "textDocument/diagnostic",
          registerOptions: { workspaceDiagnostics: true },
        },
      ],
    });
    assert.equal(session.client.getWorkspaceDiagnosticsSupport().workspaceDiagnostics, true);
    await session.server.connection.sendRequest("client/registerCapability", { bogus: 1 });
    assert.equal(session.client.getWorkspaceDiagnosticsSupport().workspaceDiagnostics, true);
  }));

test("a diagnostic refresh clears open documents and re-pulls them in pull mode", () =>
  withSession({ capabilities: { diagnosticProvider: true } }, async (session) => {
    const filePath = await session.writeFile("r.ts", "r\n");
    let round = 0;
    session.server.respond("textDocument/diagnostic", () => {
      round++;
      return { kind: "full", items: [diagnostic(`round-${round}`)] };
    });
    await session.client.notify.open(filePath, "r\n", "typescript");
    await session.client.waitForDiagnostics(filePath, 2000);
    assert.deepEqual(
      session.client.getDiagnostics(filePath).map((d) => d.message),
      ["round-1"],
    );
    assert.equal(await session.server.connection.sendRequest("workspace/diagnostic/refresh"), null);
    await waitForMessages(session, filePath, ["round-2"]);
    assert.equal(session.server.requestsFor("textDocument/diagnostic").length, 2);
  }));

test("a diagnostic refresh in push mode clears open documents without pulling", () =>
  withSession({ serverId: "python" }, async (session) => {
    const filePath = await session.writeFile("p.py", "p\n");
    await session.client.notify.open(filePath, "p\n", "python");
    await publish(session, filePath, [diagnostic("pushed")]);
    await waitForMessages(session, filePath, ["pushed"]);
    await session.server.connection.sendRequest("workspace/diagnostic/refresh");
    assert.deepEqual(session.client.getDiagnostics(filePath), []);
    await delay(20);
    assert.deepEqual(session.server.requestsFor("textDocument/diagnostic"), []);
  }));

test("typescript publications log their diagnostic sequence", () =>
  withSession({ serverId: "typescript" }, async (session) => {
    const filePath = await session.writeFile("seq.ts", "s\n");
    await publish(session, filePath, [
      { ...diagnostic("one"), code: 2304 },
      { ...diagnostic("two"), code: 2304 },
    ]);
    await waitForMessages(session, filePath, ["one", "two"]);
    await publish(session, filePath, [diagnostic("three")], 4);
    await waitForMessages(session, filePath, ["three"]);
    const records = await latencyRecords("lsp_typescript_diagnostic_sequence");
    const sequence = records
      .filter((record) => record.filePath === filePath)
      .map(({ metadata }) => [
        metadata.publicationIndex,
        metadata.version,
        metadata.diagnosticCount,
        metadata.diagnosticCodes,
        metadata.settledReturn,
        metadata.settleSource,
        metadata.launchVariant,
      ]);
    assert.deepEqual(sequence, [
      [1, "push-unversioned", 2, ["2304"], true, "first-push", "unknown"],
      [2, 4, 1, [], false, "publication", "unknown"],
      [2, 4, 1, [], true, "quiet-window", "unknown"],
    ]);
  }));
