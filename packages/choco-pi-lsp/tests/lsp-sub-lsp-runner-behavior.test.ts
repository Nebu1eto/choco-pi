import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createDispatchContext, loadDispatchFileInputs } from "../clients/dispatch/dispatcher.ts";
import { FactStore } from "../clients/dispatch/fact-store.ts";
import lspRunner from "../clients/dispatch/runners/lsp.ts";
import type { RunnerResult } from "../clients/dispatch/types.ts";
import type { TouchFileResult } from "../clients/lsp/diagnostic-binding.ts";
import { getLSPService, resetLSPService } from "../clients/lsp/index.ts";
import type { LSPCodeAction, LSPDiagnostic } from "../clients/lsp/client.ts";
import type { LSPTouchFileOptions } from "../clients/lsp/service-types.ts";
import { runWithProjectTrust } from "../clients/project-trust.ts";

type TouchBehavior = TouchFileResult | undefined | Error;

interface StubbedService {
  touchCalls: LSPTouchFileOptions[];
  codeActionCalls: number[];
}

function diagnostic(
  severity: LSPDiagnostic["severity"],
  line: number,
  message: string,
): LSPDiagnostic {
  return {
    severity,
    message,
    code: `E${line}`,
    source: "pyright",
    range: { start: { line, character: 2 }, end: { line, character: 6 } },
  };
}

function stubService(options: {
  supportsLsp?: boolean;
  touch: TouchBehavior;
  actions?: LSPCodeAction[];
}): StubbedService {
  const service = getLSPService();
  const stub: StubbedService = { touchCalls: [], codeActionCalls: [] };
  service.supportsLSP = () => options.supportsLsp ?? true;
  service.touchFile = (_filePath, _content, touchOptions) => {
    stub.touchCalls.push(touchOptions ?? {});
    const touch = options.touch;
    if (touch instanceof Error) return Promise.reject(touch);
    return Promise.resolve(touch);
  };
  service.codeAction = (_filePath, line) => {
    stub.codeActionCalls.push(line);
    return Promise.resolve(options.actions ?? []);
  };
  return stub;
}

async function runOnPythonFile(
  content: string,
  flags: Record<string, boolean> = {},
): Promise<RunnerResult> {
  const dir = await mkdtemp(path.join(tmpdir(), "lsp-sub-lsp-runner-"));
  try {
    const filePath = path.join(dir, "module.py");
    await writeFile(filePath, content);
    const pi = { getFlag: (flag: string) => flags[flag] };
    const inputs = await loadDispatchFileInputs(filePath, dir);
    return await lspRunner.run(createDispatchContext(pi, new FactStore(), inputs));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const SKIPPED = { status: "skipped", diagnostics: [], semantic: "none" };
const NO_SERVER = { ...SKIPPED, unanswered: "no-server" };
const NO_ANSWER = { ...SKIPPED, unanswered: "no-answer" };
const SOURCE = "value = 1\nother = value\n";

test.afterEach(() => {
  resetLSPService();
});

test("lsp runner skips when disabled, unsupported, empty, or without a ready client", async () => {
  const disabled = stubService({ touch: { diags: [] } });
  assert.deepEqual(await runOnPythonFile(SOURCE, { "no-lsp": true }), SKIPPED);
  assert.equal(disabled.touchCalls.length, 0);
  resetLSPService();

  stubService({ supportsLsp: false, touch: { diags: [] } });
  assert.deepEqual(await runOnPythonFile(SOURCE), NO_SERVER, "an untrusted project");
  const trusted = { sessionId: undefined, state: "trusted", projectDir: tmpdir() } as const;
  assert.deepEqual(await runWithProjectTrust(trusted, () => runOnPythonFile(SOURCE)), SKIPPED);
  resetLSPService();

  const empty = stubService({ touch: { diags: [] } });
  assert.deepEqual(await runOnPythonFile(""), SKIPPED);
  assert.equal(empty.touchCalls.length, 0);
  resetLSPService();

  const noClient = stubService({ touch: undefined });
  assert.deepEqual(await runOnPythonFile(SOURCE), NO_SERVER);
  assert.equal(noClient.touchCalls.length, 1);
  assert.equal(noClient.touchCalls[0].clientScope, "with-auxiliary");
  assert.ok((noClient.touchCalls[0].auxiliaryServerIds ?? []).length > 0);
  assert.equal(noClient.touchCalls[0].diagnostics, "document");
  assert.equal(noClient.touchCalls[0].collectDiagnostics, true);
  assert.equal(noClient.touchCalls[0].source, "dispatch-lsp-runner");
});

test("lsp runner reports a server failure as a warning diagnostic", async () => {
  stubService({ touch: new Error("spawn ENOENT pyright") });
  const result = await runOnPythonFile(SOURCE);
  assert.equal(result.status, "failed");
  assert.equal(result.failureKind, "server_error");
  assert.equal(result.failureMessage, "spawn ENOENT pyright");
  assert.equal(result.semantic, "warning");
  assert.equal(result.diagnostics.length, 1);
  assert.equal(result.diagnostics[0].id, "lsp:server-error:0");
  assert.equal(result.diagnostics[0].message, "LSP server failed: spawn ENOENT pyright");
  assert.equal(result.diagnostics[0].severity, "error");
});

test("lsp runner withholds inconclusive or partially confirmed clean results", async () => {
  stubService({ touch: { diags: [diagnostic(1, 0, "boom")], inconclusive: true } });
  assert.deepEqual(await runOnPythonFile(SOURCE), NO_ANSWER);
  resetLSPService();

  stubService({ touch: { diags: [], inconclusive: true, inconclusiveServerIds: ["marksman"] } });
  assert.deepEqual(await runOnPythonFile(SOURCE), SKIPPED, "silence is how it says clean");
  resetLSPService();

  stubService({
    touch: { diags: [], primaryUnavailable: true, unconfirmedServerIds: ["pyright"] },
  });
  assert.deepEqual(await runOnPythonFile(SOURCE), NO_SERVER);
  resetLSPService();

  stubService({ touch: { diags: [], confirmation: "partial", unconfirmedServerIds: ["ruff"] } });
  assert.deepEqual(await runOnPythonFile(SOURCE), SKIPPED);
  resetLSPService();

  stubService({ touch: { diags: [], confirmation: "confirmed" } });
  assert.deepEqual(await runOnPythonFile(SOURCE), {
    status: "succeeded",
    diagnostics: [],
    semantic: "none",
    rawOutput: "no-diagnostics",
  });
});

test("lsp runner converts diagnostics and attaches quick-fix suggestions to blocking ones", async () => {
  const stub = stubService({
    touch: { diags: [diagnostic(2, 0, "unused"), diagnostic(1, 1, "undefined name")] },
    actions: [
      { title: "  Add   import ", kind: "quickfix" },
      { title: "Add import", kind: "quickfix.import" },
      { title: "Refactor", kind: "refactor" },
    ],
  });
  const result = await runOnPythonFile(SOURCE);
  assert.deepEqual(stub.codeActionCalls, [1]);
  assert.equal(result.status, "failed");
  assert.equal(result.failureKind, "blocking_diagnostics");
  assert.equal(result.semantic, "blocking");
  assert.deepEqual(
    result.diagnostics.map((d) => [
      d.id,
      d.line,
      d.column,
      d.severity,
      d.semantic,
      d.fixSuggestion,
    ]),
    [
      ["lsp:E0:0", 1, 3, "warning", "warning", undefined],
      ["lsp:E1:1", 2, 3, "error", "blocking", "LSP quick fixes: Add import"],
    ],
  );
});

test("lsp runner treats warning-only diagnostics as a successful warning result", async () => {
  stubService({ touch: { diags: [diagnostic(2, 0, "unused")] } });
  const result = await runOnPythonFile(SOURCE);
  assert.equal(result.status, "succeeded");
  assert.equal(result.failureKind, undefined);
  assert.equal(result.semantic, "warning");
  assert.equal(result.diagnostics.length, 1);
});
