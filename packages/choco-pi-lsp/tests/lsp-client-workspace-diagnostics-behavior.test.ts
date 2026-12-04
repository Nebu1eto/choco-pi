import assert from "node:assert/strict";
import test from "node:test";
import { hashDiagnosticContent } from "../clients/lsp/diagnostic-binding.ts";
import type { LSPDiagnostic } from "../clients/lsp/client/types.ts";
import { lspError, startFakeSession, type FakeSession } from "./lsp-client-fake-server.ts";

function diagnostic(message: string): LSPDiagnostic {
  return {
    severity: 1,
    message,
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
  };
}

async function withWorkspaceSession(
  scenario: (session: FakeSession) => Promise<void>,
  capabilities = { diagnosticProvider: { workspaceDiagnostics: true } },
): Promise<void> {
  const session = await startFakeSession({ capabilities });
  try {
    await scenario(session);
  } finally {
    await session.dispose();
  }
}

function respondWorkspace(session: FakeSession, items: unknown[]): void {
  session.server.respond("workspace/diagnostic", () => ({ items }));
}

test("workspace pulls are skipped without support or budget", async () => {
  await withWorkspaceSession(
    async (session) => {
      assert.equal(await session.client.requestWorkspaceDiagnostics(5000), undefined);
      assert.deepEqual(session.server.requestsFor("workspace/diagnostic"), []);
    },
    { diagnosticProvider: { workspaceDiagnostics: false } },
  );
  await withWorkspaceSession(async (session) => {
    assert.equal(await session.client.requestWorkspaceDiagnostics(4), undefined);
    assert.deepEqual(session.server.requestsFor("workspace/diagnostic"), []);
  });
});

test("full workspace reports are hashed, cached and replayed when unchanged", () =>
  withWorkspaceSession(async (session) => {
    const filePath = await session.writeFile("w.ts", "content\n");
    const uri = session.uriOf(filePath);
    respondWorkspace(session, [
      { kind: "full" },
      { uri, kind: "full", resultId: "w1", items: [diagnostic("w")] },
    ]);
    const expected = [
      { filePath, diagnostics: [diagnostic("w")], contentHash: hashDiagnosticContent("content\n") },
    ];
    assert.deepEqual(await session.client.requestWorkspaceDiagnostics(5000), expected);
    respondWorkspace(session, [{ uri, kind: "unchanged", resultId: "w2" }]);
    assert.deepEqual(await session.client.requestWorkspaceDiagnostics(5000), expected);
    respondWorkspace(session, [{ uri, kind: "full", items: [] }]);
    await session.client.requestWorkspaceDiagnostics(5000);
    await session.client.requestWorkspaceDiagnostics(5000);
    assert.deepEqual(session.server.requestsFor("workspace/diagnostic"), [
      { previousResultIds: [] },
      { previousResultIds: [{ uri, value: "w1" }] },
      { previousResultIds: [{ uri, value: "w2" }] },
      { previousResultIds: [] },
    ]);
  }));

test("a full report for a missing file has no content hash", () =>
  withWorkspaceSession(async (session) => {
    const filePath = `${session.root}/missing.ts`;
    respondWorkspace(session, [{ uri: session.uriOf(filePath), kind: "full" }]);
    assert.deepEqual(await session.client.requestWorkspaceDiagnostics(5000), [
      { filePath, diagnostics: [], contentHash: undefined },
    ]);
  }));

test("an unchanged report without a cached basis falls back to a document pull", () =>
  withWorkspaceSession(async (session) => {
    const found = await session.writeFile("found.ts", "f\n");
    const clean = await session.writeFile("clean.ts", "c\n");
    session.server.respond("textDocument/diagnostic", (params) =>
      JSON.stringify(params).includes("found.ts")
        ? { kind: "full", items: [diagnostic("pulled")] }
        : { kind: "full", items: [] },
    );
    respondWorkspace(session, [
      { uri: session.uriOf(found), kind: "unchanged" },
      { uri: session.uriOf(clean), kind: "unchanged" },
    ]);
    assert.deepEqual(await session.client.requestWorkspaceDiagnostics(5000), [
      { filePath: found, diagnostics: [diagnostic("pulled")], contentHash: undefined },
    ]);
    assert.equal(session.server.requestsFor("textDocument/diagnostic").length, 2);
  }));

test("empty or failing workspace reports yield undefined and failures are recorded", () =>
  withWorkspaceSession(async (session) => {
    session.server.respond("workspace/diagnostic", () => ({}));
    assert.equal(await session.client.requestWorkspaceDiagnostics(5000), undefined);
    session.server.respond("workspace/diagnostic", () => lspError(-32603, "workspace broke"));
    assert.equal(await session.client.requestWorkspaceDiagnostics(5000), undefined);
    session.server.respond("workspace/diagnostic", () => new Promise(() => {}));
    assert.equal(await session.client.requestWorkspaceDiagnostics(30), undefined);
    const failures = (session.client.getPullFailureHistory?.() ?? []).map((f) => [
      f.method,
      f.code,
      f.message,
    ]);
    assert.deepEqual(failures, [
      ["workspace/diagnostic", -32603, "workspace broke"],
      ["workspace/diagnostic", undefined, "Timeout after 30ms"],
    ]);
  }));
