import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { LSPClientInfo } from "../clients/lsp/client.ts";
import type { LSPServerInfo } from "../clients/lsp/server.ts";
import { ensureClientForServer, spawnClient } from "../clients/lsp/service-spawn.ts";
import type { LSPServiceInternals } from "../clients/lsp/service-internals.ts";
import { OPTIONAL_LSP_SERVER_IDS } from "../clients/lsp/service-tunables.ts";
import type { SpawnedServer } from "../clients/lsp/service-types.ts";
import { normalizeMapKey } from "../clients/path-utils.ts";
import { compile, num } from "@earendil-works/pi-schema";
import { setProjectTrustState } from "../clients/project-trust.ts";
import { flushSessionStartLog, SESSIONSTART_LOG_FILE } from "../clients/sessionstart-logger.ts";
import { createFakeLspPair, latencyRecords, type FakeLspPair } from "./lsp-client-fake-server.ts";
import { createFakeClient, createFakeLspCore } from "./lsp-sub-lsp-fakes.ts";

setProjectTrustState("trusted");

type SpawnBehavior = "unavailable" | "throw" | "launch" | "destroy-mid-spawn" | "destroy-mid-init";

interface SpawnHarness {
  id: string;
  root: string;
  filePath: string;
  key: string;
  core: LSPServiceInternals;
  server: LSPServerInfo;
  spawnCalls: Array<boolean | undefined>;
  pairs: FakeLspPair[];
  shutdowns: string[];
  known: Map<LSPClientInfo, string>;
}

interface PriorClientState {
  alive: boolean;
  intentional?: boolean;
  uptimeMs?: number;
}

interface SpawnScenario {
  label: string;
  behavior: SpawnBehavior;
  optional?: boolean;
  arrange?: (harness: SpawnHarness) => void;
  act?: (harness: SpawnHarness) => Promise<Array<SpawnedServer | undefined>>;
}

interface StateSnapshot {
  brokenSeconds: number | "expired" | undefined;
  permanentlyBroken: boolean;
  optionalDisabled: boolean;
  failureCount: number | undefined;
  runtimeExitCount: number | undefined;
  runtimeExitWindow: number | undefined;
  clientStored: boolean;
  inFlight: boolean;
  spawnedAtSet: boolean;
  lastUsedSet: boolean;
  optionalFailureLogged: boolean;
}

interface SpawnOutcome {
  returned: string[];
  spawnCalls: Array<boolean | undefined>;
  shutdowns: string[];
  killSignals: number;
  state: StateSnapshot;
  sessionLog: string[];
  skippedBroken: Array<{ permanent: unknown; retrySeconds: number | undefined }>;
  respawns: Array<{ uptimeMs: unknown; intentional: unknown }>;
  handoffCleared: boolean;
}

const NOW_TOLERANCE_MS = 1_000;
const isMilliseconds = compile(num()).check;

function scriptedServer(
  harness: Omit<SpawnHarness, "server">,
  behavior: SpawnBehavior,
): LSPServerInfo {
  return {
    id: harness.id,
    name: harness.id,
    extensions: [".ts"],
    root: () => Promise.resolve(harness.root),
    spawn: (_root, options) => {
      harness.spawnCalls.push(options?.allowInstall);
      return launchFor(harness, behavior);
    },
  };
}

function launchFor(
  harness: Omit<SpawnHarness, "server">,
  behavior: SpawnBehavior,
): ReturnType<LSPServerInfo["spawn"]> {
  if (behavior === "unavailable") return Promise.resolve(undefined);
  if (behavior === "throw") return Promise.reject(new Error("boom"));
  const pair = createFakeLspPair({
    initialize: () => {
      if (behavior === "destroy-mid-init") harness.core.isDestroyed = true;
      return { capabilities: {} };
    },
  });
  harness.pairs.push(pair);
  if (behavior === "destroy-mid-spawn") harness.core.isDestroyed = true;
  return Promise.resolve({ process: pair.lspProcess, source: "direct" });
}

function existingClient(harness: SpawnHarness, prior: PriorClientState): LSPClientInfo {
  const base = createFakeClient({ serverId: harness.id, root: harness.root }).entry.client;
  const exitedAt = Date.now();
  if (prior.uptimeMs !== undefined) {
    harness.core.state.clientSpawnedAt.set(harness.key, exitedAt - prior.uptimeMs);
  }
  return {
    ...base,
    isAlive: () => prior.alive,
    wasShutdownIntentional: () => prior.intentional === true,
    getExitedAt: () => (prior.alive ? undefined : exitedAt),
    shutdown: () => {
      harness.shutdowns.push(harness.id);
      return Promise.resolve();
    },
  };
}

function installExisting(harness: SpawnHarness, prior: PriorClientState): void {
  const client = existingClient(harness, prior);
  harness.known.set(client, "existing");
  harness.core.state.clients.set(harness.key, client);
}

function installInFlight(harness: SpawnHarness): void {
  const client = createFakeClient({ serverId: harness.id, root: harness.root }).entry.client;
  harness.known.set(client, "in-flight");
  harness.core.state.inFlight.set(harness.key, Promise.resolve({ client, info: harness.server }));
}

function brokenSeconds(harness: SpawnHarness): StateSnapshot["brokenSeconds"] {
  const until = harness.core.state.broken.get(harness.key);
  if (until === undefined) return undefined;
  const remaining = until - Date.now();
  return remaining <= 0 ? "expired" : Math.round(remaining / NOW_TOLERANCE_MS);
}

function snapshotState(harness: SpawnHarness): StateSnapshot {
  const { core, key } = harness;
  return {
    brokenSeconds: brokenSeconds(harness),
    permanentlyBroken: core.permanentlyBroken.has(key),
    optionalDisabled: core.optionalDisabled.has(key),
    failureCount: core.failureCounts.get(key),
    runtimeExitCount: core.runtimeExitCounts.get(key),
    runtimeExitWindow: core.runtimeExitWindow.get(key)?.length,
    clientStored: core.state.clients.has(key),
    inFlight: core.state.inFlight.has(key),
    spawnedAtSet: core.state.clientSpawnedAt.has(key),
    lastUsedSet: core.clientLastUsedAt.has(key),
    optionalFailureLogged: core.optionalFailureLogged.has(key),
  };
}

async function sessionLogSize(): Promise<number> {
  await flushSessionStartLog();
  const text = await readFile(SESSIONSTART_LOG_FILE, "utf8").catch(() => "");
  return text.length;
}

async function sessionLogSince(offset: number, harness: SpawnHarness): Promise<string[]> {
  await flushSessionStartLog();
  const text = await readFile(SESSIONSTART_LOG_FILE, "utf8").catch(() => "");
  return text
    .slice(offset)
    .split("\n")
    .filter((line) => line.includes(` ${harness.id}:`))
    .map((line) => normalizeLogLine(line, harness));
}

function normalizeLogLine(line: string, harness: SpawnHarness): string {
  return line
    .replace(/^\[[^\]]+\] /, "")
    .replaceAll(harness.filePath, "<file>")
    .replaceAll(harness.root, "<root>")
    .replaceAll(harness.id, "<id>")
    .replace(/\(\d+ms\)/g, "(<n>ms)");
}

async function telemetryFor(
  harness: SpawnHarness,
): Promise<Pick<SpawnOutcome, "skippedBroken" | "respawns">> {
  const skipped = await latencyRecords("lsp_client_skipped_broken");
  const respawned = await latencyRecords("lsp_server_respawn");
  return {
    skippedBroken: skipped
      .filter((record) => record.metadata.serverId === harness.id)
      .map((record) => ({
        permanent: record.metadata.permanent,
        retrySeconds: isMilliseconds(record.metadata.retryInMs)
          ? Math.round(record.metadata.retryInMs / NOW_TOLERANCE_MS)
          : undefined,
      })),
    respawns: respawned
      .filter((record) => record.metadata.serverId === harness.id)
      .map((record) => ({
        uptimeMs: record.metadata.uptimeMs,
        intentional: record.metadata.intentional,
      })),
  };
}

function describeReturn(harness: SpawnHarness, result: SpawnedServer | undefined): string {
  if (!result) return "undefined";
  const known = harness.known.get(result.client);
  if (known) return known;
  return result.info === harness.server ? "spawned" : "other";
}

function createHarness(dir: string, scenario: SpawnScenario): SpawnHarness {
  const id = `spawn-char-${scenario.label}`;
  const root = path.join(dir, scenario.label);
  const partial = {
    id,
    root,
    filePath: path.join(root, "index.ts"),
    key: `${id}:${normalizeMapKey(root)}`,
    core: createFakeLspCore().core,
    spawnCalls: [],
    pairs: [],
    shutdowns: [],
    known: new Map<LSPClientInfo, string>(),
  };
  return { ...partial, server: scriptedServer(partial, scenario.behavior) };
}

function ensureOnce(harness: SpawnHarness): Promise<Array<SpawnedServer | undefined>> {
  return ensureClientForServer(harness.core, harness.filePath, harness.server).then((r) => [r]);
}

function spawnDirect(allowInstall: boolean) {
  return async (harness: SpawnHarness): Promise<Array<SpawnedServer | undefined>> => [
    await spawnClient(
      harness.core,
      harness.server,
      harness.root,
      harness.key,
      harness.filePath,
      allowInstall,
    ),
  ];
}

async function releaseClients(harness: SpawnHarness): Promise<void> {
  const client = harness.core.state.clients.get(harness.key);
  if (client && harness.pairs.length > 0) await client.shutdown({ fast: true }).catch(() => {});
  for (const pair of harness.pairs) pair.close();
}

async function runSpawnScenario(scenario: SpawnScenario, dir: string): Promise<SpawnOutcome> {
  const harness = createHarness(dir, scenario);
  if (scenario.optional) OPTIONAL_LSP_SERVER_IDS.add(harness.id);
  scenario.arrange?.(harness);
  const handoffBefore = harness.core.generationHandoff;
  const logOffset = await sessionLogSize();
  const results = await (scenario.act ?? ensureOnce)(harness);
  const outcome: SpawnOutcome = {
    returned: results.map((result) => describeReturn(harness, result)),
    spawnCalls: harness.spawnCalls,
    shutdowns: harness.shutdowns,
    killSignals: harness.pairs.reduce((sum, pair) => sum + pair.child.receivedSignals.length, 0),
    state: snapshotState(harness),
    sessionLog: await sessionLogSince(logOffset, harness),
    ...(await telemetryFor(harness)),
    handoffCleared: handoffBefore !== undefined && harness.core.generationHandoff === undefined,
  };
  await releaseClients(harness);
  OPTIONAL_LSP_SERVER_IDS.delete(harness.id);
  return outcome;
}

const MINUTE_MS = 60_000;

function presetWindow(harness: SpawnHarness, agesMs: number[]): void {
  const now = Date.now();
  harness.core.runtimeExitWindow.set(
    harness.key,
    agesMs.map((age) => now - age),
  );
}

function ensureTwice(harness: SpawnHarness): Promise<Array<SpawnedServer | undefined>> {
  return ensureOnce(harness).then(async (first) => [...first, ...(await ensureOnce(harness))]);
}

function spawnTwice(allowInstall: boolean) {
  return async (harness: SpawnHarness): Promise<Array<SpawnedServer | undefined>> => [
    ...(await spawnDirect(allowInstall)(harness)),
    ...(await spawnDirect(allowInstall)(harness)),
  ];
}

async function spawnUntrusted(harness: SpawnHarness): Promise<Array<SpawnedServer | undefined>> {
  setProjectTrustState("untrusted");
  try {
    return await spawnDirect(true)(harness);
  } finally {
    setProjectTrustState("trusted");
  }
}

const ENSURE_SCENARIOS: SpawnScenario[] = [
  {
    label: "warm-reuse",
    behavior: "launch",
    arrange: (h) => {
      installExisting(h, { alive: true });
    },
    act: ensureTwice,
  },
  {
    label: "optional-disabled",
    behavior: "launch",
    optional: true,
    arrange: (h) => h.core.optionalDisabled.add(h.key),
  },
  {
    label: "permanently-broken",
    behavior: "launch",
    arrange: (h) => h.core.permanentlyBroken.add(h.key),
  },
  {
    label: "cooldown-active",
    behavior: "launch",
    arrange: (h) => h.core.state.broken.set(h.key, Date.now() + 30_000),
  },
  {
    label: "cooldown-expired-optional",
    behavior: "unavailable",
    optional: true,
    arrange: (h) => h.core.state.broken.set(h.key, Date.now() - 1),
  },
  {
    label: "intentional-exit",
    behavior: "launch",
    arrange: (h) => {
      installExisting(h, { alive: false, intentional: true, uptimeMs: 1_000 });
    },
  },
  {
    label: "early-exit",
    behavior: "launch",
    arrange: (h) => {
      installExisting(h, { alive: false, uptimeMs: 1_000 });
    },
  },
  {
    label: "early-exit-fifth",
    behavior: "launch",
    arrange: (h) => {
      h.core.runtimeExitCounts.set(h.key, 4);
      installExisting(h, { alive: false, uptimeMs: 1_000 });
    },
  },
  {
    label: "early-exit-optional-fifth",
    behavior: "launch",
    optional: true,
    arrange: (h) => {
      h.core.runtimeExitCounts.set(h.key, 4);
      installExisting(h, { alive: false, uptimeMs: 1_000 });
    },
  },
  {
    label: "window-trip",
    behavior: "launch",
    arrange: (h) => {
      presetWindow(h, [MINUTE_MS, MINUTE_MS, MINUTE_MS, MINUTE_MS]);
      installExisting(h, { alive: false, uptimeMs: 2 * MINUTE_MS });
    },
  },
  {
    label: "window-trip-optional",
    behavior: "launch",
    optional: true,
    arrange: (h) => {
      presetWindow(h, [MINUTE_MS, MINUTE_MS, MINUTE_MS, MINUTE_MS]);
      installExisting(h, { alive: false, uptimeMs: 2 * MINUTE_MS });
    },
  },
  {
    label: "window-trip-early",
    behavior: "launch",
    arrange: (h) => {
      presetWindow(h, [MINUTE_MS, MINUTE_MS, MINUTE_MS, MINUTE_MS]);
      installExisting(h, { alive: false, uptimeMs: 1_000 });
    },
  },
  {
    label: "late-exit-stale-window",
    behavior: "unavailable",
    arrange: (h) => {
      presetWindow(h, [20 * MINUTE_MS]);
      h.core.runtimeExitCounts.set(h.key, 2);
      installExisting(h, { alive: false, uptimeMs: 11 * MINUTE_MS });
    },
  },
  {
    label: "late-exit-fresh-window",
    behavior: "unavailable",
    arrange: (h) => {
      presetWindow(h, [MINUTE_MS]);
      installExisting(h, { alive: false, uptimeMs: 11 * MINUTE_MS });
    },
  },
  { label: "in-flight", behavior: "launch", arrange: installInFlight },
  {
    label: "handoff",
    behavior: "unavailable",
    arrange: (h) => {
      h.core.generationHandoff = Promise.resolve();
    },
  },
  {
    label: "destroyed-during-handoff",
    behavior: "launch",
    arrange: (h) => {
      h.core.generationHandoff = Promise.resolve().then(() => {
        h.core.isDestroyed = true;
      });
    },
  },
  { label: "ensure-spawn-success", behavior: "launch" },
];

const SPAWN_SCENARIOS: SpawnScenario[] = [
  { label: "spawn-unavailable-install", behavior: "unavailable", act: spawnDirect(true) },
  {
    label: "spawn-unavailable-install-fifth",
    behavior: "unavailable",
    arrange: (h) => h.core.failureCounts.set(h.key, 4),
    act: spawnDirect(true),
  },
  { label: "spawn-unavailable-no-install", behavior: "unavailable", act: spawnDirect(false) },
  { label: "spawn-throws", behavior: "throw", act: spawnDirect(false) },
  {
    label: "spawn-throws-fifth",
    behavior: "throw",
    arrange: (h) => h.core.failureCounts.set(h.key, 4),
    act: spawnDirect(false),
  },
  {
    label: "spawn-throws-optional-twice",
    behavior: "throw",
    optional: true,
    act: spawnTwice(false),
  },
  { label: "destroyed-mid-spawn", behavior: "destroy-mid-spawn", act: spawnDirect(false) },
  { label: "destroyed-mid-init", behavior: "destroy-mid-init", act: spawnDirect(false) },
  { label: "untrusted", behavior: "launch", act: spawnUntrusted },
  {
    label: "optional-success-clears",
    behavior: "launch",
    optional: true,
    arrange: (h) => {
      h.core.optionalFailureLogged.add(h.key);
      h.core.optionalDisabled.add(h.key);
      h.core.failureCounts.set(h.key, 2);
    },
    act: spawnDirect(false),
  },
];

const EXPECTED_OUTCOMES = new Map<string, SpawnOutcome>(
  Object.entries({
    "warm-reuse": {
      returned: ["existing", "existing"],
      spawnCalls: [],
      shutdowns: [],
      killSignals: 0,
      state: {
        brokenSeconds: undefined,
        permanentlyBroken: false,
        optionalDisabled: false,
        failureCount: undefined,
        runtimeExitCount: undefined,
        runtimeExitWindow: undefined,
        clientStored: true,
        inFlight: false,
        spawnedAtSet: false,
        lastUsedSet: true,
        optionalFailureLogged: false,
      },
      sessionLog: ["lsp warm-start <id>: reused root=<root> file=<file>"],
      skippedBroken: [],
      respawns: [],
      handoffCleared: false,
    },
    "optional-disabled": {
      returned: ["undefined"],
      spawnCalls: [],
      shutdowns: [],
      killSignals: 0,
      state: {
        brokenSeconds: undefined,
        permanentlyBroken: false,
        optionalDisabled: true,
        failureCount: undefined,
        runtimeExitCount: undefined,
        runtimeExitWindow: undefined,
        clientStored: false,
        inFlight: false,
        spawnedAtSet: false,
        lastUsedSet: false,
        optionalFailureLogged: false,
      },
      sessionLog: [],
      skippedBroken: [],
      respawns: [],
      handoffCleared: false,
    },
    "permanently-broken": {
      returned: ["undefined"],
      spawnCalls: [],
      shutdowns: [],
      killSignals: 0,
      state: {
        brokenSeconds: undefined,
        permanentlyBroken: true,
        optionalDisabled: false,
        failureCount: undefined,
        runtimeExitCount: undefined,
        runtimeExitWindow: undefined,
        clientStored: false,
        inFlight: false,
        spawnedAtSet: false,
        lastUsedSet: false,
        optionalFailureLogged: false,
      },
      sessionLog: [],
      skippedBroken: [{ permanent: true, retrySeconds: undefined }],
      respawns: [],
      handoffCleared: false,
    },
    "cooldown-active": {
      returned: ["undefined"],
      spawnCalls: [],
      shutdowns: [],
      killSignals: 0,
      state: {
        brokenSeconds: 30,
        permanentlyBroken: false,
        optionalDisabled: false,
        failureCount: undefined,
        runtimeExitCount: undefined,
        runtimeExitWindow: undefined,
        clientStored: false,
        inFlight: false,
        spawnedAtSet: false,
        lastUsedSet: false,
        optionalFailureLogged: false,
      },
      sessionLog: [],
      skippedBroken: [{ permanent: undefined, retrySeconds: 30 }],
      respawns: [],
      handoffCleared: false,
    },
    "cooldown-expired-optional": {
      returned: ["undefined"],
      spawnCalls: [false],
      shutdowns: [],
      killSignals: 0,
      state: {
        brokenSeconds: 15,
        permanentlyBroken: false,
        optionalDisabled: false,
        failureCount: undefined,
        runtimeExitCount: undefined,
        runtimeExitWindow: undefined,
        clientStored: false,
        inFlight: false,
        spawnedAtSet: false,
        lastUsedSet: false,
        optionalFailureLogged: false,
      },
      sessionLog: [
        "lsp spawn <id>: start root=<root> install=disabled file=<file>",
        "lsp spawn <id>: unavailable (<n>ms)",
        "lsp spawn <id>: unavailable with install disabled; temporary cooldown only",
      ],
      skippedBroken: [],
      respawns: [],
      handoffCleared: false,
    },
    "intentional-exit": {
      returned: ["spawned"],
      spawnCalls: [false],
      shutdowns: ["spawn-char-intentional-exit"],
      killSignals: 0,
      state: {
        brokenSeconds: undefined,
        permanentlyBroken: false,
        optionalDisabled: false,
        failureCount: undefined,
        runtimeExitCount: undefined,
        runtimeExitWindow: undefined,
        clientStored: true,
        inFlight: false,
        spawnedAtSet: true,
        lastUsedSet: true,
        optionalFailureLogged: false,
      },
      sessionLog: [
        "lsp spawn <id>: start root=<root> install=disabled file=<file>",
        "lsp spawn <id>: success source=direct (<n>ms)",
        "lsp workspace-diag probe <id>: advertised=false mode=push-only provider=none",
      ],
      skippedBroken: [],
      respawns: [{ uptimeMs: 1000, intentional: true }],
      handoffCleared: false,
    },
    "early-exit": {
      returned: ["undefined"],
      spawnCalls: [],
      shutdowns: ["spawn-char-early-exit"],
      killSignals: 0,
      state: {
        brokenSeconds: 15,
        permanentlyBroken: false,
        optionalDisabled: false,
        failureCount: undefined,
        runtimeExitCount: 1,
        runtimeExitWindow: 1,
        clientStored: false,
        inFlight: false,
        spawnedAtSet: false,
        lastUsedSet: false,
        optionalFailureLogged: false,
      },
      sessionLog: ["lsp respawn <id>: early post-init exit 1/5 (uptimeMs=1000), cooldown=15000ms"],
      skippedBroken: [{ permanent: undefined, retrySeconds: 15 }],
      respawns: [{ uptimeMs: 1000, intentional: false }],
      handoffCleared: false,
    },
    "early-exit-fifth": {
      returned: ["undefined"],
      spawnCalls: [],
      shutdowns: ["spawn-char-early-exit-fifth"],
      killSignals: 0,
      state: {
        brokenSeconds: 240,
        permanentlyBroken: true,
        optionalDisabled: false,
        failureCount: undefined,
        runtimeExitCount: 5,
        runtimeExitWindow: 1,
        clientStored: false,
        inFlight: false,
        spawnedAtSet: false,
        lastUsedSet: false,
        optionalFailureLogged: false,
      },
      sessionLog: [
        "lsp respawn <id>: permanently disabled after 5 early post-init exits (uptimeMs=1000)",
      ],
      skippedBroken: [{ permanent: undefined, retrySeconds: 240 }],
      respawns: [{ uptimeMs: 1000, intentional: false }],
      handoffCleared: false,
    },
    "early-exit-optional-fifth": {
      returned: ["undefined"],
      spawnCalls: [],
      shutdowns: ["spawn-char-early-exit-optional-fifth"],
      killSignals: 0,
      state: {
        brokenSeconds: 240,
        permanentlyBroken: false,
        optionalDisabled: false,
        failureCount: undefined,
        runtimeExitCount: 5,
        runtimeExitWindow: 1,
        clientStored: false,
        inFlight: false,
        spawnedAtSet: false,
        lastUsedSet: false,
        optionalFailureLogged: false,
      },
      sessionLog: ["lsp respawn <id>: early post-init exit 5/5 (uptimeMs=1000), cooldown=240000ms"],
      skippedBroken: [{ permanent: undefined, retrySeconds: 240 }],
      respawns: [{ uptimeMs: 1000, intentional: false }],
      handoffCleared: false,
    },
    "window-trip": {
      returned: ["undefined"],
      spawnCalls: [],
      shutdowns: ["spawn-char-window-trip"],
      killSignals: 0,
      state: {
        brokenSeconds: 300,
        permanentlyBroken: true,
        optionalDisabled: false,
        failureCount: undefined,
        runtimeExitCount: undefined,
        runtimeExitWindow: 5,
        clientStored: false,
        inFlight: false,
        spawnedAtSet: false,
        lastUsedSet: false,
        optionalFailureLogged: false,
      },
      sessionLog: [
        "lsp respawn <id>: permanently disabled (windowed-rate trip: 5 deaths within 15m, uptimeMs=120000)",
      ],
      skippedBroken: [{ permanent: undefined, retrySeconds: 300 }],
      respawns: [{ uptimeMs: 120000, intentional: false }],
      handoffCleared: false,
    },
    "window-trip-optional": {
      returned: ["undefined"],
      spawnCalls: [],
      shutdowns: ["spawn-char-window-trip-optional"],
      killSignals: 0,
      state: {
        brokenSeconds: 300,
        permanentlyBroken: false,
        optionalDisabled: true,
        failureCount: undefined,
        runtimeExitCount: undefined,
        runtimeExitWindow: undefined,
        clientStored: false,
        inFlight: false,
        spawnedAtSet: false,
        lastUsedSet: false,
        optionalFailureLogged: false,
      },
      sessionLog: [
        "lsp respawn <id>: optional server cooled down (windowed-rate trip: 5 deaths within 15m)",
      ],
      skippedBroken: [{ permanent: undefined, retrySeconds: 300 }],
      respawns: [{ uptimeMs: 120000, intentional: false }],
      handoffCleared: false,
    },
    "window-trip-early": {
      returned: ["undefined"],
      spawnCalls: [],
      shutdowns: ["spawn-char-window-trip-early"],
      killSignals: 0,
      state: {
        brokenSeconds: 15,
        permanentlyBroken: true,
        optionalDisabled: false,
        failureCount: undefined,
        runtimeExitCount: 1,
        runtimeExitWindow: 5,
        clientStored: false,
        inFlight: false,
        spawnedAtSet: false,
        lastUsedSet: false,
        optionalFailureLogged: false,
      },
      sessionLog: [
        "lsp respawn <id>: permanently disabled (windowed-rate trip: 5 deaths within 15m, uptimeMs=1000)",
        "lsp respawn <id>: early post-init exit 1/5 (uptimeMs=1000), cooldown=15000ms",
      ],
      skippedBroken: [{ permanent: undefined, retrySeconds: 15 }],
      respawns: [{ uptimeMs: 1000, intentional: false }],
      handoffCleared: false,
    },
    "late-exit-stale-window": {
      returned: ["undefined"],
      spawnCalls: [false],
      shutdowns: ["spawn-char-late-exit-stale-window"],
      killSignals: 0,
      state: {
        brokenSeconds: 15,
        permanentlyBroken: false,
        optionalDisabled: false,
        failureCount: undefined,
        runtimeExitCount: undefined,
        runtimeExitWindow: undefined,
        clientStored: false,
        inFlight: false,
        spawnedAtSet: false,
        lastUsedSet: false,
        optionalFailureLogged: false,
      },
      sessionLog: [
        "lsp spawn <id>: start root=<root> install=disabled file=<file>",
        "lsp spawn <id>: unavailable (<n>ms)",
        "lsp spawn <id>: unavailable with install disabled; temporary cooldown only",
      ],
      skippedBroken: [],
      respawns: [{ uptimeMs: 660000, intentional: false }],
      handoffCleared: false,
    },
    "late-exit-fresh-window": {
      returned: ["undefined"],
      spawnCalls: [false],
      shutdowns: ["spawn-char-late-exit-fresh-window"],
      killSignals: 0,
      state: {
        brokenSeconds: 15,
        permanentlyBroken: false,
        optionalDisabled: false,
        failureCount: undefined,
        runtimeExitCount: undefined,
        runtimeExitWindow: 1,
        clientStored: false,
        inFlight: false,
        spawnedAtSet: false,
        lastUsedSet: false,
        optionalFailureLogged: false,
      },
      sessionLog: [
        "lsp spawn <id>: start root=<root> install=disabled file=<file>",
        "lsp spawn <id>: unavailable (<n>ms)",
        "lsp spawn <id>: unavailable with install disabled; temporary cooldown only",
      ],
      skippedBroken: [],
      respawns: [{ uptimeMs: 660000, intentional: false }],
      handoffCleared: false,
    },
    "in-flight": {
      returned: ["in-flight"],
      spawnCalls: [],
      shutdowns: [],
      killSignals: 0,
      state: {
        brokenSeconds: undefined,
        permanentlyBroken: false,
        optionalDisabled: false,
        failureCount: undefined,
        runtimeExitCount: undefined,
        runtimeExitWindow: undefined,
        clientStored: false,
        inFlight: false,
        spawnedAtSet: false,
        lastUsedSet: false,
        optionalFailureLogged: false,
      },
      sessionLog: [],
      skippedBroken: [],
      respawns: [],
      handoffCleared: false,
    },
    handoff: {
      returned: ["undefined"],
      spawnCalls: [false],
      shutdowns: [],
      killSignals: 0,
      state: {
        brokenSeconds: 15,
        permanentlyBroken: false,
        optionalDisabled: false,
        failureCount: undefined,
        runtimeExitCount: undefined,
        runtimeExitWindow: undefined,
        clientStored: false,
        inFlight: false,
        spawnedAtSet: false,
        lastUsedSet: false,
        optionalFailureLogged: false,
      },
      sessionLog: [
        "lsp spawn <id>: start root=<root> install=disabled file=<file>",
        "lsp spawn <id>: unavailable (<n>ms)",
        "lsp spawn <id>: unavailable with install disabled; temporary cooldown only",
      ],
      skippedBroken: [],
      respawns: [],
      handoffCleared: true,
    },
    "destroyed-during-handoff": {
      returned: ["undefined"],
      spawnCalls: [],
      shutdowns: [],
      killSignals: 0,
      state: {
        brokenSeconds: undefined,
        permanentlyBroken: false,
        optionalDisabled: false,
        failureCount: undefined,
        runtimeExitCount: undefined,
        runtimeExitWindow: undefined,
        clientStored: false,
        inFlight: false,
        spawnedAtSet: false,
        lastUsedSet: false,
        optionalFailureLogged: false,
      },
      sessionLog: [],
      skippedBroken: [],
      respawns: [],
      handoffCleared: true,
    },
    "ensure-spawn-success": {
      returned: ["spawned"],
      spawnCalls: [false],
      shutdowns: [],
      killSignals: 0,
      state: {
        brokenSeconds: undefined,
        permanentlyBroken: false,
        optionalDisabled: false,
        failureCount: undefined,
        runtimeExitCount: undefined,
        runtimeExitWindow: undefined,
        clientStored: true,
        inFlight: false,
        spawnedAtSet: true,
        lastUsedSet: true,
        optionalFailureLogged: false,
      },
      sessionLog: [
        "lsp spawn <id>: start root=<root> install=disabled file=<file>",
        "lsp spawn <id>: success source=direct (<n>ms)",
        "lsp workspace-diag probe <id>: advertised=false mode=push-only provider=none",
      ],
      skippedBroken: [],
      respawns: [],
      handoffCleared: false,
    },
    "spawn-unavailable-install": {
      returned: ["undefined"],
      spawnCalls: [true],
      shutdowns: [],
      killSignals: 0,
      state: {
        brokenSeconds: 15,
        permanentlyBroken: false,
        optionalDisabled: false,
        failureCount: 1,
        runtimeExitCount: undefined,
        runtimeExitWindow: undefined,
        clientStored: false,
        inFlight: false,
        spawnedAtSet: false,
        lastUsedSet: false,
        optionalFailureLogged: false,
      },
      sessionLog: [
        "lsp spawn <id>: start root=<root> install=enabled file=<file>",
        "lsp spawn <id>: unavailable (<n>ms)",
      ],
      skippedBroken: [],
      respawns: [],
      handoffCleared: false,
    },
    "spawn-unavailable-install-fifth": {
      returned: ["undefined"],
      spawnCalls: [true],
      shutdowns: [],
      killSignals: 0,
      state: {
        brokenSeconds: 240,
        permanentlyBroken: true,
        optionalDisabled: false,
        failureCount: 5,
        runtimeExitCount: undefined,
        runtimeExitWindow: undefined,
        clientStored: false,
        inFlight: false,
        spawnedAtSet: false,
        lastUsedSet: false,
        optionalFailureLogged: false,
      },
      sessionLog: [
        "lsp spawn <id>: start root=<root> install=enabled file=<file>",
        "lsp spawn <id>: unavailable (<n>ms)",
        "lsp spawn <id>: permanently disabled after 5 failures",
      ],
      skippedBroken: [],
      respawns: [],
      handoffCleared: false,
    },
    "spawn-unavailable-no-install": {
      returned: ["undefined"],
      spawnCalls: [false],
      shutdowns: [],
      killSignals: 0,
      state: {
        brokenSeconds: 15,
        permanentlyBroken: false,
        optionalDisabled: false,
        failureCount: undefined,
        runtimeExitCount: undefined,
        runtimeExitWindow: undefined,
        clientStored: false,
        inFlight: false,
        spawnedAtSet: false,
        lastUsedSet: false,
        optionalFailureLogged: false,
      },
      sessionLog: [
        "lsp spawn <id>: start root=<root> install=disabled file=<file>",
        "lsp spawn <id>: unavailable (<n>ms)",
        "lsp spawn <id>: unavailable with install disabled; temporary cooldown only",
      ],
      skippedBroken: [],
      respawns: [],
      handoffCleared: false,
    },
    "spawn-throws": {
      returned: ["undefined"],
      spawnCalls: [false],
      shutdowns: [],
      killSignals: 0,
      state: {
        brokenSeconds: 15,
        permanentlyBroken: false,
        optionalDisabled: false,
        failureCount: 1,
        runtimeExitCount: undefined,
        runtimeExitWindow: undefined,
        clientStored: false,
        inFlight: false,
        spawnedAtSet: false,
        lastUsedSet: false,
        optionalFailureLogged: false,
      },
      sessionLog: [
        "lsp spawn <id>: start root=<root> install=disabled file=<file>",
        "lsp spawn <id>: failed (<n>ms) error=boom",
      ],
      skippedBroken: [],
      respawns: [],
      handoffCleared: false,
    },
    "spawn-throws-fifth": {
      returned: ["undefined"],
      spawnCalls: [false],
      shutdowns: [],
      killSignals: 0,
      state: {
        brokenSeconds: 240,
        permanentlyBroken: true,
        optionalDisabled: false,
        failureCount: 5,
        runtimeExitCount: undefined,
        runtimeExitWindow: undefined,
        clientStored: false,
        inFlight: false,
        spawnedAtSet: false,
        lastUsedSet: false,
        optionalFailureLogged: false,
      },
      sessionLog: [
        "lsp spawn <id>: start root=<root> install=disabled file=<file>",
        "lsp spawn <id>: failed (<n>ms) error=boom",
        "lsp spawn <id>: permanently disabled after 5 failures",
      ],
      skippedBroken: [],
      respawns: [],
      handoffCleared: false,
    },
    "spawn-throws-optional-twice": {
      returned: ["undefined", "undefined"],
      spawnCalls: [false, false],
      shutdowns: [],
      killSignals: 0,
      state: {
        brokenSeconds: 300,
        permanentlyBroken: false,
        optionalDisabled: true,
        failureCount: 2,
        runtimeExitCount: undefined,
        runtimeExitWindow: undefined,
        clientStored: false,
        inFlight: false,
        spawnedAtSet: false,
        lastUsedSet: false,
        optionalFailureLogged: true,
      },
      sessionLog: [
        "lsp spawn <id>: start root=<root> install=disabled file=<file>",
        "lsp spawn <id>: failed (<n>ms) error=boom",
        "lsp spawn <id>: start root=<root> install=disabled file=<file>",
      ],
      skippedBroken: [],
      respawns: [],
      handoffCleared: false,
    },
    "destroyed-mid-spawn": {
      returned: ["undefined"],
      spawnCalls: [false],
      shutdowns: [],
      killSignals: 1,
      state: {
        brokenSeconds: undefined,
        permanentlyBroken: false,
        optionalDisabled: false,
        failureCount: undefined,
        runtimeExitCount: undefined,
        runtimeExitWindow: undefined,
        clientStored: false,
        inFlight: false,
        spawnedAtSet: false,
        lastUsedSet: false,
        optionalFailureLogged: false,
      },
      sessionLog: [
        "lsp spawn <id>: start root=<root> install=disabled file=<file>",
        "lsp spawn <id>: aborted (service shut down mid-spawn)",
      ],
      skippedBroken: [],
      respawns: [],
      handoffCleared: false,
    },
    "destroyed-mid-init": {
      returned: ["undefined"],
      spawnCalls: [false],
      shutdowns: [],
      killSignals: 1,
      state: {
        brokenSeconds: undefined,
        permanentlyBroken: false,
        optionalDisabled: false,
        failureCount: undefined,
        runtimeExitCount: undefined,
        runtimeExitWindow: undefined,
        clientStored: false,
        inFlight: false,
        spawnedAtSet: false,
        lastUsedSet: false,
        optionalFailureLogged: false,
      },
      sessionLog: [
        "lsp spawn <id>: start root=<root> install=disabled file=<file>",
        "lsp spawn <id>: aborted (service shut down mid-initialize)",
      ],
      skippedBroken: [],
      respawns: [],
      handoffCleared: false,
    },
    untrusted: {
      returned: ["undefined"],
      spawnCalls: [],
      shutdowns: [],
      killSignals: 0,
      state: {
        brokenSeconds: undefined,
        permanentlyBroken: false,
        optionalDisabled: false,
        failureCount: undefined,
        runtimeExitCount: undefined,
        runtimeExitWindow: undefined,
        clientStored: false,
        inFlight: false,
        spawnedAtSet: false,
        lastUsedSet: false,
        optionalFailureLogged: false,
      },
      sessionLog: [
        "lsp spawn <id>: refused — project is not trusted (host isProjectTrusted() === false)",
      ],
      skippedBroken: [],
      respawns: [],
      handoffCleared: false,
    },
    "optional-success-clears": {
      returned: ["spawned"],
      spawnCalls: [false],
      shutdowns: [],
      killSignals: 0,
      state: {
        brokenSeconds: undefined,
        permanentlyBroken: false,
        optionalDisabled: false,
        failureCount: undefined,
        runtimeExitCount: undefined,
        runtimeExitWindow: undefined,
        clientStored: true,
        inFlight: false,
        spawnedAtSet: true,
        lastUsedSet: true,
        optionalFailureLogged: false,
      },
      sessionLog: [
        "lsp spawn <id>: start root=<root> install=disabled file=<file>",
        "lsp spawn <id>: success source=direct (<n>ms)",
        "lsp workspace-diag probe <id>: advertised=false mode=push-only provider=none",
      ],
      skippedBroken: [],
      respawns: [],
      handoffCleared: false,
    },
  }),
);

const ENV = {
  CHOCO_PI_LSP_DISABLE_LSP_INSTALL: "1",
  CHOCO_PI_LSP_TEST_MODE: "0",
};

test("ensureClientForServer and spawnClient keep their breaker bookkeeping per scenario", async (t) => {
  const previous = Object.keys(ENV).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, ENV);
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "lsp-service-spawn-")));
  t.after(async () => {
    for (const [key, value] of previous) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  });

  for (const scenario of [...ENSURE_SCENARIOS, ...SPAWN_SCENARIOS]) {
    await t.test(scenario.label, async () => {
      const outcome = await runSpawnScenario(scenario, dir);
      assert.deepEqual(outcome, EXPECTED_OUTCOMES.get(scenario.label));
    });
  }
});
