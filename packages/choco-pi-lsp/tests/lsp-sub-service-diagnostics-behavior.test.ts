import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { LSPDiagnostic } from "../clients/lsp/client.ts";
import { getServersForFileWithConfig } from "../clients/lsp/config.ts";
import { getDiagnostics } from "../clients/lsp/service-diagnostics.ts";
import type { LSPDiagnosticsMode } from "../clients/lsp/service-types.ts";
import { normalizeMapKey } from "../clients/path-utils.ts";
import {
  createFakeClient,
  createFakeLspCore,
  registerFakeClient,
  type FakeClientScript,
} from "./lsp-sub-lsp-fakes.ts";

const ERROR: LSPDiagnostic = {
  severity: 1,
  message: "boom",
  range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
};
const WARNING: LSPDiagnostic = {
  severity: 2,
  message: "meh",
  range: { start: { line: 1, character: 0 }, end: { line: 1, character: 1 } },
};

interface DiagnosticsScenario {
  label: string;
  clients?: Array<Omit<FakeClientScript, "root">>;
  destroyed?: boolean;
  stale?: LSPDiagnostic[];
  mode?: LSPDiagnosticsMode;
}

async function runDiagnosticsScenario(scenario: DiagnosticsScenario, dir: string) {
  const filePath = path.join(dir, `${scenario.label}.ts`);
  await writeFile(filePath, "x");
  const key = normalizeMapKey(filePath);
  const harness = createFakeLspCore();
  const spawned = (scenario.clients ?? []).map((script) =>
    createFakeClient({ root: dir, ...script }),
  );
  harness.service.primary = spawned.find((entry) => entry.entry.info.role !== "auxiliary")?.entry;
  harness.service.auxiliaries = spawned
    .filter((entry) => entry.entry.info.role === "auxiliary")
    .map((entry) => entry.entry);
  for (const entry of spawned) {
    await registerFakeClient(harness, entry, filePath);
    await entry.entry.client.notify.open(filePath, "x", "typescript");
  }
  if (scenario.stale) harness.core.lastKnownDiagnostics.set(key, scenario.stale);
  harness.core.lastKnownContentHash.set(key, "hash");
  if (scenario.destroyed) harness.core.isDestroyed = true;
  const diagnostics = await getDiagnostics(harness.core, filePath, scenario.mode);
  const health = harness.core.lastDiagnosticsHealth.get(key);
  return {
    diagnostics,
    health: health
      ? { ...health, checkedAt: Number.isNaN(Date.parse(health.checkedAt)) ? "invalid" : "iso" }
      : undefined,
    candidates: getServersForFileWithConfig(filePath).map((server) => server.id),
    lastKnown: harness.core.lastKnownDiagnostics.get(key),
    lastKnownHash: harness.core.lastKnownContentHash.get(key),
  };
}

const dir = await realpath(await mkdtemp(path.join(tmpdir(), "lsp-sub-diag-")));
test.after(() => rm(dir, { recursive: true, force: true }));

test("getDiagnostics: destroyed", async () => {
  const outcome = await runDiagnosticsScenario({ label: "destroyed", destroyed: true }, dir);
  assert.deepEqual(outcome.diagnostics, []);
  assert.deepEqual(outcome.health, {
    health: "destroyed",
    failureKind: "destroyed",
    serverCountAttempted: 0,
    serverCountReady: 0,
    candidateServerIds: outcome.candidates,
    mergedCount: 0,
    dedupDroppedCount: 0,
    checkedAt: "iso",
  });
  assert.equal(outcome.lastKnownHash, "hash");
});

test("getDiagnostics: no clients", async () => {
  const outcome = await runDiagnosticsScenario({ label: "none" }, dir);
  assert.deepEqual(outcome.diagnostics, []);
  assert.equal(outcome.health?.health, "no_clients");
  assert.equal(outcome.health?.mergedCount, 0);
  assert.equal(outcome.lastKnownHash, "hash");
});

test("getDiagnostics: no clients with stale diagnostics", async () => {
  const outcome = await runDiagnosticsScenario({ label: "stale", stale: [WARNING] }, dir);
  assert.deepEqual(outcome.diagnostics, [WARNING]);
  assert.deepEqual(outcome.health, {
    health: "no_clients_stale",
    failureKind: "no_clients_stale",
    serverCountAttempted: 0,
    serverCountReady: 0,
    candidateServerIds: outcome.candidates,
    mergedCount: 1,
    dedupDroppedCount: 0,
    checkedAt: "iso",
  });
});

test("getDiagnostics: merged across servers with dedup", async () => {
  const outcome = await runDiagnosticsScenario(
    {
      label: "merged",
      clients: [
        { serverId: "fake-lang", publishOnOpen: [ERROR, WARNING] },
        { serverId: "fake-aux", role: "auxiliary", publishOnOpen: [ERROR] },
      ],
    },
    dir,
  );
  assert.deepEqual(outcome.diagnostics, [ERROR, WARNING]);
  assert.deepEqual(outcome.health, {
    health: "ok",
    failureKind: "success",
    serverCountAttempted: 2,
    serverCountReady: 2,
    candidateServerIds: outcome.candidates,
    mergedCount: 2,
    dedupDroppedCount: 1,
    checkedAt: "iso",
  });
  assert.deepEqual(outcome.lastKnown, [ERROR, WARNING]);
  assert.equal(outcome.lastKnownHash, undefined);
});

test("getDiagnostics: empty document-mode result clears last known", async () => {
  const outcome = await runDiagnosticsScenario(
    {
      label: "empty",
      mode: "document",
      stale: [WARNING],
      clients: [{ serverId: "fake-lang", publishOnOpen: [] }],
    },
    dir,
  );
  assert.deepEqual(outcome.diagnostics, []);
  assert.equal(outcome.health?.health, "ok_empty");
  assert.equal(outcome.health?.failureKind, "ok_empty");
  assert.equal(outcome.health?.serverCountReady, 1);
  assert.equal(outcome.lastKnown, undefined);
  assert.equal(outcome.lastKnownHash, undefined);
});
