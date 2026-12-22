import assert from "node:assert/strict";
import test from "node:test";
import { PULL_DIAGNOSTICS_RETRY_INTERVAL_MS } from "../clients/lsp/client/constants.ts";
import type { LSPDiagnostic } from "../clients/lsp/client/types.ts";
import { delay, lspError, startFakeSession, type FakeSession } from "./lsp-client-fake-server.ts";
import { elapsedMs, fastestAttempt } from "./timing-support.ts";

function diagnostic(message: string): LSPDiagnostic {
  return {
    severity: 2,
    message,
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
  };
}

function messagesOf(session: FakeSession, filePath: string): string[] {
  return session.client.getDiagnostics(filePath).map((d) => d.message);
}

function failuresOf(session: FakeSession) {
  return (session.client.getPullFailureHistory?.() ?? []).map(({ method, code, message }) => ({
    method,
    code,
    message,
  }));
}

async function withPullSession(scenario: (session: FakeSession) => Promise<void>): Promise<void> {
  const session = await startFakeSession({ capabilities: { diagnosticProvider: true } });
  try {
    await scenario(session);
  } finally {
    await session.dispose();
  }
}

test("document pulls store full reports and reuse result ids for unchanged reports", () =>
  withPullSession(async (session) => {
    const filePath = await session.writeFile("a.ts", "a\n");
    const uri = session.uriOf(filePath);
    const reports: unknown[] = [
      { kind: "full", resultId: "r1", items: [diagnostic("first")] },
      { kind: "unchanged", resultId: "r2" },
      { kind: "unchanged" },
    ];
    session.server.respond("textDocument/diagnostic", () => reports.shift());
    for (let round = 0; round < 3; round++) {
      await session.client.waitForDiagnostics(filePath, 2000);
      assert.deepEqual(messagesOf(session, filePath), ["first"]);
    }
    assert.deepEqual(session.server.requestsFor("textDocument/diagnostic"), [
      { textDocument: { uri } },
      { textDocument: { uri }, previousResultId: "r1" },
      { textDocument: { uri }, previousResultId: "r2" },
    ]);
    assert.equal(session.client.getDiagnosticsVersionForPath(filePath), 1);
    assert.deepEqual(session.client.getDiagnosticBinding(filePath), { contentHash: undefined });
  }));

test("related documents in a pull report are stored under their own paths", () =>
  withPullSession(async (session) => {
    const filePath = await session.writeFile("main.ts", "m\n");
    const otherPath = await session.writeFile("other.ts", "o\n");
    const otherUri = session.uriOf(otherPath);
    session.server.respond("textDocument/diagnostic", () => ({
      kind: "full",
      items: [],
      relatedDocuments: {
        [otherUri]: { kind: "full", resultId: "rel-1", items: [diagnostic("related")] },
      },
    }));
    await session.client.waitForDiagnostics(filePath, 2000);
    assert.deepEqual(messagesOf(session, filePath), []);
    assert.deepEqual(messagesOf(session, otherPath), ["related"]);
    session.server.respond("textDocument/diagnostic", () => ({ kind: "unchanged" }));
    await session.client.waitForDiagnostics(otherPath, 2000);
    assert.deepEqual(session.server.requestsFor("textDocument/diagnostic").at(-1), {
      textDocument: { uri: otherUri },
      previousResultId: "rel-1",
    });
    assert.deepEqual(messagesOf(session, otherPath), ["related"]);
  }));

test("a clean pull settles at once without retrying or waiting for pushes", () =>
  withPullSession(async (session) => {
    session.server.respond("textDocument/diagnostic", () => ({ kind: "full", items: [] }));
    const fastest = await fastestAttempt(PULL_DIAGNOSTICS_RETRY_INTERVAL_MS, async (attempt) => {
      const filePath = await session.writeFile(`clean${attempt}.ts`, "c\n");
      const elapsed = await elapsedMs(() => session.client.waitForDiagnostics(filePath, 5000));
      assert.equal(session.server.requestsFor("textDocument/diagnostic").length, attempt + 1);
      return elapsed;
    });
    assert.ok(fastest < PULL_DIAGNOSTICS_RETRY_INTERVAL_MS);
    assert.deepEqual(failuresOf(session), []);
  }));

test("failed pulls are recorded unless the method is unsupported", () =>
  withPullSession(async (session) => {
    const budgetMs = PULL_DIAGNOSTICS_RETRY_INTERVAL_MS - 1;
    const filePath = await session.writeFile("f.ts", "f\n");
    session.server.respond("textDocument/diagnostic", () => lspError(-32601, "Unhandled method"));
    await session.client.waitForDiagnostics(filePath, 100, { pullOnly: true });
    assert.deepEqual(failuresOf(session), []);
    session.server.respond("textDocument/diagnostic", () => null);
    await session.client.waitForDiagnostics(filePath, budgetMs, { pullOnly: true });
    session.server.respond("textDocument/diagnostic", () => lspError(-32603, "pull broke"));
    await session.client.waitForDiagnostics(filePath, budgetMs, { pullOnly: true });
    assert.deepEqual(failuresOf(session), [
      { method: "textDocument/diagnostic", code: undefined, message: "empty response" },
      { method: "textDocument/diagnostic", code: -32603, message: "pull broke" },
    ]);
  }));

test("an unanswered pull times out within its budget and is recorded", () =>
  withPullSession(async (session) => {
    const filePath = await session.writeFile("slow.ts", "s\n");
    session.server.respond("textDocument/diagnostic", () => new Promise(() => {}));
    await session.client.waitForDiagnostics(filePath, 50, { pullOnly: true });
    assert.deepEqual(failuresOf(session), [
      { method: "textDocument/diagnostic", code: undefined, message: "Timeout after 50ms" },
    ]);
    assert.equal(session.server.requestsFor("textDocument/diagnostic").length, 1);
  }));

test("an unavailable pull falls back to waiting for pushed diagnostics", () =>
  withPullSession(async (session) => {
    session.server.respond("textDocument/diagnostic", () => null);
    const fastest = await fastestAttempt(2000, async (attempt) => {
      const filePath = await session.writeFile(`push${attempt}.ts`, "p\n");
      const waiting = session.client.waitForDiagnostics(filePath, 3000);
      await session.server.waitForRequests("textDocument/diagnostic");
      await delay(400);
      await session.server.connection.sendNotification("textDocument/publishDiagnostics", {
        uri: session.uriOf(filePath),
        diagnostics: [diagnostic("pushed")],
      });
      const elapsed = await elapsedMs(() => waiting);
      assert.deepEqual(messagesOf(session, filePath), ["pushed"]);
      return elapsed;
    });
    assert.ok(fastest < 2000);
  }));

test("a budget below the usable minimum skips the pull entirely", () =>
  withPullSession(async (session) => {
    const filePath = await session.writeFile("skip.ts", "s\n");
    await session.client.waitForDiagnostics(filePath, 4, { pullOnly: true });
    assert.deepEqual(session.server.requestsFor("textDocument/diagnostic"), []);
  }));

test("every registered pull identifier is requested and merged", () =>
  withPullSession(async (session) => {
    const filePath = await session.writeFile("multi.ts", "m\n");
    await session.server.connection.sendRequest("client/registerCapability", {
      registrations: [
        { id: "b", method: "textDocument/diagnostic", registerOptions: { identifier: "beta" } },
        { id: "a", method: "textDocument/diagnostic", registerOptions: { identifier: "alpha" } },
      ],
    });
    session.server.respond("textDocument/diagnostic", (params) => {
      const identifier = JSON.stringify(params).includes("alpha") ? "alpha" : "other";
      return { kind: "full", items: identifier === "alpha" ? [diagnostic("from-alpha")] : [] };
    });
    await session.client.waitForDiagnostics(filePath, 2000);
    const identifiers = session.server
      .requestsFor("textDocument/diagnostic")
      .map((params) => /"identifier":"(\w+)"/.exec(JSON.stringify(params))?.[1] ?? "bare");
    assert.deepEqual(identifiers.sort(), ["alpha", "bare", "beta"]);
    assert.deepEqual(messagesOf(session, filePath), ["from-alpha"]);
  }));

test("a pull answer that arrives after the document changed is discarded and retried within the budget", () =>
  withPullSession(async (session) => {
    const filePath = await session.writeFile("race.ts", "r\n");
    await session.client.notify.open(filePath, "r\n", "typescript");
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    session.server.respond("textDocument/diagnostic", async () => {
      await gate;
      return { kind: "full", items: [diagnostic("first")] };
    });
    const waiting = session.client.waitForDiagnostics(filePath, 2000, { pullOnly: true });
    await session.server.waitForRequests("textDocument/diagnostic");
    await session.client.notify.change(filePath, "r2\n");
    release?.();
    await waiting;
    assert.deepEqual(messagesOf(session, filePath), ["first"]);
    assert.equal(session.server.requestsFor("textDocument/diagnostic").length, 2);
  }));
