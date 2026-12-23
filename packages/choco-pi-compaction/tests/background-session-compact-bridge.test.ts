import "./isolated-agent-dir.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { Api, Model } from "@earendil-works/pi-ai";
import {
  AgentSession,
  type ExtensionAPI,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";

import { getCoordinator } from "../src/background/registry.ts";
import type { TextSummarizer } from "../src/background/text-backend-contract.ts";
import { liveSessionCompactDefers } from "../src/background-host/session-compact.ts";
import registerCompaction, { mainOwnerKey } from "../src/index.ts";
import {
  compactionEntries,
  createHost,
  type Host,
  mentions,
  reply,
} from "./host-boundary-fixture.ts";

interface SessionMethods {
  compact: (
    this: AgentSession,
    ...args: Parameters<AgentSession["compact"]>
  ) => ReturnType<AgentSession["compact"]>;
  prompt: (
    this: AgentSession,
    ...args: Parameters<AgentSession["prompt"]>
  ) => ReturnType<AgentSession["prompt"]>;
}

const SESSION_METHODS: SessionMethods = AgentSession.prototype;
const STOCK_COMPACT = SESSION_METHODS.compact;
const STOCK_PROMPT = SESSION_METHODS.prompt;

const HOST_REJECTION = /Cannot submit a prompt while compaction is in progress/;

const SUMMARY = [
  "## Goal",
  "BRIDGE-CHECKPOINT",
  "## Constraints & Preferences",
  "- None",
  "## Progress",
  "### Done",
  "- Seeded",
  "### In Progress",
  "- Working",
  "### Blocked",
  "",
  "## Key Decisions",
  "- None",
  "## Next Steps",
  "1. Continue",
  "## Critical Context",
  "- None",
].join("\n");

const SIDECAR = {
  enabled: true,
  text: true,
  prepareAt: 0.99,
  hysteresis: 0,
  reserveTokens: 0,
  retryBaseMs: 0,
  cooldownMs: 0,
  timeoutMs: 20_000,
  maxOutputTokens: 1_000,
};

function textSummarizer(model: Model<Api>): TextSummarizer {
  return {
    scope: { provider: model.provider, model: model.id, baseUrl: model.baseUrl },
    summarize: () =>
      Promise.resolve({
        text: SUMMARY,
        usage: {
          input: 10,
          output: 5,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 15,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        toolCallCount: 0,
      }),
  };
}

function compactionWithSidecar(file: string): ExtensionFactory {
  return (pi) => {
    registerCompaction(pi, {
      retryPolicy: { enabled: false, maxRetries: 0, baseDelayMs: 0, maxAgentDelayMs: 0 },
      compactionPolicy: () => ({ keepRecentTokens: 1, reserveTokens: 0 }),
      background: {
        settingsPaths: () => [file],
        createTextSummarizer: (model: Model<Api>) => textSummarizer(model),
      },
    });
  };
}

async function startHost(file: string): Promise<Host> {
  return createHost({
    contextWindow: 100_000,
    extensions: [compactionWithSidecar(file)],
    respond: (index) =>
      Promise.resolve(reply(`R${index}`, { usageInput: index === 0 ? 60_000 : 20_000 })),
  });
}

async function shutDown(host: Host): Promise<void> {
  await host.session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });
  await host.dispose();
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

interface CompactionGate {
  entered: boolean;
  release: () => void;
  readonly extension: ExtensionFactory;
}

function compactionGate(): CompactionGate {
  let open = (): void => undefined;
  const released = new Promise<void>((resolve) => {
    open = resolve;
  });
  const gate: CompactionGate = {
    entered: false,
    release: () => {
      open();
    },
    extension: (pi: ExtensionAPI) => {
      pi.on("session_before_compact", async () => {
        gate.entered = true;
        await released;
        return undefined;
      });
    },
  };
  return gate;
}

async function sidecarOff(dir: string): Promise<string> {
  const file = join(dir, "background-compaction-off.json");
  await writeFile(file, JSON.stringify({ ...SIDECAR, enabled: false }));
  return file;
}

test("the stock host rejects a prompt issued during a manual compaction", async () => {
  assert.equal(liveSessionCompactDefers(), 0, "no bridge before any registration");
  assert.equal(SESSION_METHODS.prompt, STOCK_PROMPT, "the host's own prompt");
  const gate = compactionGate();
  const host = await createHost({ extensions: [gate.extension] });
  try {
    await host.session.prompt("GO");
    const compacted = host.session.compact();
    await waitFor(() => gate.entered, "the host compaction started");
    assert.equal(host.session.isCompacting, true);
    await assert.rejects(host.session.prompt("DURING-COMPACTION"), HOST_REJECTION);
    gate.release();
    await compacted;
    assert.equal(
      host.calls.some((call) => mentions(call, "DURING-COMPACTION")),
      false,
      "the rejected prompt never reached the provider",
    );
  } finally {
    gate.release();
    await host.dispose();
  }
});

test(
  "two registrations share one AgentSession.compact patch; the last release restores it",
  { timeout: 30_000 },
  async () => {
    const original = SESSION_METHODS.compact;
    assert.equal(original, STOCK_COMPACT);
    assert.equal(liveSessionCompactDefers(), 0, "no bridge before any registration");
    const dir = await mkdtemp(join(tmpdir(), "choco-pi-session-compact-bridge-"));
    const file = join(dir, "background-compaction.json");
    await writeFile(file, JSON.stringify(SIDECAR));
    let first: Host | undefined;
    let second: Host | undefined;
    try {
      first = await startHost(file);
      const patched = SESSION_METHODS.compact;
      const patchedPrompt = SESSION_METHODS.prompt;
      assert.notEqual(patched, original, "the first registration installed the patch");
      assert.notEqual(patchedPrompt, STOCK_PROMPT, "and the prompt wrapper");
      assert.equal(liveSessionCompactDefers(), 1);
      second = await startHost(file);
      assert.equal(liveSessionCompactDefers(), 2, "both registrations are live");
      assert.equal(SESSION_METHODS.compact, patched, "the second one did not stack");
      assert.equal(SESSION_METHODS.prompt, patchedPrompt, "nor wrap prompt again");
      await shutDown(second);
      second = undefined;
      assert.equal(liveSessionCompactDefers(), 1, "only the departed registration left");
      assert.equal(SESSION_METHODS.compact, patched, "exactly one patch remains");
      const ownerKey = mainOwnerKey(first.manager.getSessionId());
      await first.session.prompt("GO");
      const hostEvents: string[] = [];
      const unsubscribe = first.session.subscribe((event) => {
        if (event.type === "compaction_start" || event.type === "compaction_end") {
          hostEvents.push(event.type);
        }
      });
      assert.equal(await first.session.compact(), undefined, "taken over and resolved at once");
      unsubscribe();
      assert.deepEqual(hostEvents, [], "no host compaction started");
      assert.equal(first.aborts(), 0, "the agent was not aborted");
      const installed = (): boolean => getCoordinator(ownerKey)?.status().state === "installed";
      await waitFor(installed, "background checkpoint installed");
      assert.equal(compactionEntries(first.manager.getBranch()).length, 1);
      assert.equal(first.summarizerCalls.length, 0, "the host summarizer never ran");
      await shutDown(first);
      first = undefined;
      assert.equal(liveSessionCompactDefers(), 0);
      assert.equal(SESSION_METHODS.compact, original, "the host method is restored");
      assert.equal(SESSION_METHODS.prompt, STOCK_PROMPT, "and the host's prompt");
      assert.equal(
        Object.getOwnPropertyDescriptor(AgentSession.prototype, "prompt")?.enumerable,
        false,
        "with its original attributes",
      );
      first = await startHost(file);
      assert.equal(liveSessionCompactDefers(), 1);
      assert.notEqual(SESSION_METHODS.compact, original);
      await shutDown(first);
      first = undefined;
      assert.equal(SESSION_METHODS.compact, original, "restored again");
      assert.equal(SESSION_METHODS.prompt, STOCK_PROMPT, "prompt restored again");
    } finally {
      if (second !== undefined) await shutDown(second);
      if (first !== undefined) await shutDown(first);
      await rm(dir, { recursive: true, force: true });
    }
  },
);

interface SessionHolder {
  session: AgentSession | undefined;
}

async function startGatedHost(
  dir: string,
  gate: CompactionGate,
  extra: readonly ExtensionFactory[] = [],
): Promise<Host> {
  return createHost({
    extensions: [compactionWithSidecar(await sidecarOff(dir)), gate.extension, ...extra],
  });
}

test("a prompt issued during a manual compaction waits for it and is sent afterwards", async () => {
  const dir = await mkdtemp(join(tmpdir(), "choco-pi-session-prompt-wait-"));
  const gate = compactionGate();
  let host: Host | undefined;
  try {
    host = await startGatedHost(dir, gate);
    assert.notEqual(SESSION_METHODS.prompt, STOCK_PROMPT, "the wrapper is installed");
    await host.session.prompt("GO");
    const compacted = host.session.compact();
    await waitFor(() => gate.entered, "the host compaction started");
    const state = { settled: false };
    const during = host.session.prompt("DURING-COMPACTION").then(() => {
      state.settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(state.settled, false, "the prompt waits while the compaction runs");
    assert.equal(
      host.calls.some((call) => mentions(call, "DURING-COMPACTION")),
      false,
      "nothing was sent yet",
    );
    gate.release();
    const result = await compacted;
    assert.ok(result?.summary.includes("HOST-SUMMARY"), "the compaction completed");
    await during;
    const sent = host.calls.find((call) => mentions(call, "DURING-COMPACTION"));
    assert.ok(sent, "the prompt reached the provider");
    assert.ok(mentions(sent, "HOST-SUMMARY"), "on the compacted context");
    assert.equal(compactionEntries(host.manager.getBranch()).length, 1);
  } finally {
    gate.release();
    if (host !== undefined) await shutDown(host);
    await rm(dir, { recursive: true, force: true });
  }
});

test("an extension command issued during a manual compaction runs at once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "choco-pi-session-prompt-command-"));
  const gate = compactionGate();
  const ran: boolean[] = [];
  const holder: SessionHolder = { session: undefined };
  let host: Host | undefined;
  try {
    host = await startGatedHost(dir, gate, [
      (pi) => {
        pi.registerCommand("probe", {
          description: "records whether a compaction was running",
          handler: () => {
            ran.push(holder.session?.isCompacting === true);
            return Promise.resolve();
          },
        });
      },
    ]);
    holder.session = host.session;
    await host.session.prompt("GO");
    const compacted = host.session.compact();
    await waitFor(() => gate.entered, "the host compaction started");
    await host.session.prompt("/probe");
    assert.deepEqual(ran, [true], "ran during the compaction");
    assert.equal(host.session.isCompacting, true, "the compaction is still running");
    const plain = host.session.prompt("/probe", { expandPromptTemplates: false });
    gate.release();
    await compacted;
    await plain;
    assert.deepEqual(ran, [true], "the plain text was not run as the command");
    assert.ok(
      host.calls.some((call) => mentions(call, "/probe")),
      "it was sent as a prompt",
    );
  } finally {
    gate.release();
    if (host !== undefined) await shutDown(host);
    await rm(dir, { recursive: true, force: true });
  }
});

interface InputGate {
  entered: boolean;
  readonly behaviors: (string | undefined)[];
  readonly extension: ExtensionFactory;
  startRun(): void;
  release(): void;
}

function inputGate(heldText: string): InputGate {
  const released = Promise.withResolvers<void>();
  let api: ExtensionAPI | undefined;
  const gate: InputGate = {
    entered: false,
    behaviors: [],
    extension: (pi) => {
      api = pi;
      pi.on("input", async (event) => {
        if (event.text !== heldText) return undefined;
        gate.behaviors.push(event.streamingBehavior);
        gate.entered = true;
        await released.promise;
        return undefined;
      });
    },
    startRun: () => {
      assert.ok(api);
      api.sendMessage(
        { customType: "overtaking-run", content: "OVERTAKING-RUN", display: false },
        { triggerTurn: true },
      );
    },
    release: () => {
      released.resolve();
    },
  };
  return gate;
}

async function startOvertakenHost(
  dir: string,
  gate: InputGate,
  firstReply: Promise<void>,
): Promise<Host> {
  return createHost({
    extensions: [gate.extension, compactionWithSidecar(await sidecarOff(dir))],
    respond: async (index) => {
      if (index === 0) await firstReply;
      return reply(`R${index}`);
    },
  });
}

for (const [name, options, queue] of [
  ["is steered into it", undefined, "steering"],
  ["keeps the delivery its caller chose", { streamingBehavior: "followUp" }, "followUp"],
] as const) {
  test(`a prompt overtaken by another run during its input hooks ${name}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "choco-pi-session-prompt-overtaken-"));
    const gate = inputGate("USER-PROMPT");
    const firstReply = Promise.withResolvers<void>();
    let host: Host | undefined;
    try {
      host = await startOvertakenHost(dir, gate, firstReply.promise);
      const { session, calls } = host;
      const prompted = session.prompt("USER-PROMPT", options);
      await waitFor(() => gate.entered, "the slow input hook");
      gate.startRun();
      await waitFor(() => calls.length === 1, "the overtaking run");
      gate.release();
      await prompted;
      assert.deepEqual(gate.behaviors, [undefined], "input hooks still see an idle submission");
      const queued =
        queue === "steering" ? session.getSteeringMessages() : session.getFollowUpMessages();
      assert.deepEqual(queued, ["USER-PROMPT"]);
      firstReply.resolve();
      await session.waitForIdle();
      assert.ok(
        calls.some((call) => mentions(call, "USER-PROMPT")),
        "the prompt reached the provider",
      );
    } finally {
      gate.release();
      firstReply.resolve();
      if (host !== undefined) await shutDown(host);
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test("a prompt submitted while a run streams still needs an explicit delivery", async () => {
  const dir = await mkdtemp(join(tmpdir(), "choco-pi-session-prompt-streaming-"));
  const gate = inputGate("UNUSED");
  const firstReply = Promise.withResolvers<void>();
  let host: Host | undefined;
  try {
    host = await startOvertakenHost(dir, gate, firstReply.promise);
    const { session, calls } = host;
    const running = session.prompt("GO");
    await waitFor(() => calls.length === 1, "the first run");
    await assert.rejects(session.prompt("NO-DELIVERY"), /Agent is already processing/);
    firstReply.resolve();
    await running;
  } finally {
    firstReply.resolve();
    if (host !== undefined) await shutDown(host);
    await rm(dir, { recursive: true, force: true });
  }
});

function restoreHostMethods(): void {
  AgentSession.prototype.compact = STOCK_COMPACT;
  AgentSession.prototype.prompt = STOCK_PROMPT;
  Reflect.deleteProperty(globalThis, Symbol.for("choco-pi:compaction-session-compact-bridge:v1"));
}

test(
  "a slot retained under a stacked compact patch keeps the prompt wrapper for the next install",
  { timeout: 30_000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "choco-pi-session-compact-stacked-"));
    const file = join(dir, "background-compaction.json");
    await writeFile(file, JSON.stringify(SIDECAR));
    let host: Host | undefined;
    try {
      host = await startHost(file);
      const ours = SESSION_METHODS.compact;
      const wrapped = SESSION_METHODS.prompt;
      assert.notEqual(wrapped, STOCK_PROMPT, "the first install wrapped prompt");
      const later: typeof STOCK_COMPACT = async function laterCompact(this: AgentSession, ...args) {
        return ours.apply(this, args);
      };
      AgentSession.prototype.compact = later;
      await shutDown(host);
      host = undefined;
      assert.equal(liveSessionCompactDefers(), 0, "no registration left");
      assert.equal(SESSION_METHODS.compact, later, "the later patch is left in place");
      assert.equal(SESSION_METHODS.prompt, wrapped, "the prompt wrapper stays");
      host = await startHost(file);
      assert.equal(liveSessionCompactDefers(), 1);
      assert.equal(SESSION_METHODS.prompt, wrapped, "no second prompt wrapper");
    } finally {
      if (host !== undefined) await shutDown(host);
      restoreHostMethods();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "a stacked prompt patch keeps the slot (and our compact) for the next install",
  { timeout: 30_000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "choco-pi-session-prompt-stacked-"));
    const gate = compactionGate();
    let host: Host | undefined;
    try {
      host = await startGatedHost(dir, gate);
      const ours = SESSION_METHODS.compact;
      const wrapped = SESSION_METHODS.prompt;
      const later: typeof STOCK_PROMPT = async function laterPrompt(this: AgentSession, ...args) {
        return wrapped.apply(this, args);
      };
      AgentSession.prototype.prompt = later;
      await shutDown(host);
      host = undefined;
      assert.equal(liveSessionCompactDefers(), 0, "no registration left");
      assert.equal(SESSION_METHODS.prompt, later, "the later prompt patch is left");
      assert.equal(SESSION_METHODS.compact, ours, "our compact stays with the slot");
      host = await startGatedHost(dir, gate);
      assert.equal(liveSessionCompactDefers(), 1, "the reinstall reused the slot");
      assert.equal(SESSION_METHODS.compact, ours, "no second compact patch");
      assert.equal(SESSION_METHODS.prompt, later, "no second prompt wrapper");
      await host.session.prompt("GO");
      const compacted = host.session.compact();
      await waitFor(() => gate.entered, "the host compaction started");
      const during = host.session.prompt("DURING-STACKED");
      gate.release();
      await compacted;
      await during;
      const sent = host.calls.find((call) => mentions(call, "DURING-STACKED"));
      assert.ok(sent && mentions(sent, "HOST-SUMMARY"), "sent after the compaction");
    } finally {
      gate.release();
      if (host !== undefined) await shutDown(host);
      restoreHostMethods();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
