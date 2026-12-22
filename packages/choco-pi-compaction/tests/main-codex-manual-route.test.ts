import "./isolated-agent-dir.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { Api, Model } from "@earendil-works/pi-ai";
import type {
  AgentSession,
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";

import type { Backend } from "../src/background/contract.ts";
import { laneRecordsOf } from "../src/background/lane-journal.ts";
import { getCoordinator, registerBackendFactory } from "../src/background/registry.ts";
import { CODEX_BACKEND_SETTING_ID } from "../src/background/settings.ts";
import type { TextSummarizer } from "../src/background/text-backend-contract.ts";
import registerCompaction from "../src/index.ts";
import {
  CODEX_ELIGIBILITY_SLOT,
  type CodexEligibilityModel,
  mainOwnerKey,
} from "../src/ownership.ts";
import { compactionEntries, createHost, mentions, reply } from "./host-boundary-fixture.ts";

const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const agentDir = await mkdtemp(join(tmpdir(), "choco-pi-codex-manual-agent-"));
await writeFile(
  join(agentDir, "choco-pi-codex.json"),
  JSON.stringify({ compaction: { responsesCompaction: true } }),
);
process.env.PI_CODING_AGENT_DIR = agentDir;
test.after(async () => {
  if (previousAgentDir === undefined) Reflect.deleteProperty(process.env, "PI_CODING_AGENT_DIR");
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  await rm(agentDir, { recursive: true, force: true });
});

const codexAttempts: string[] = [];
const codexFactory = { calls: 0 };
registerBackendFactory(CODEX_BACKEND_SETTING_ID, () => {
  codexFactory.calls += 1;
  const probe: Backend = {
    id: CODEX_BACKEND_SETTING_ID,
    capability: () => Promise.resolve({ supported: true }),
    isLegalCut: () => {
      codexAttempts.push("isLegalCut");
      return { legal: false, reason: "no-legal-cut", detail: "no_state" };
    },
    prepare: () => {
      codexAttempts.push("prepare");
      return Promise.resolve({
        ok: false,
        reason: "no-legal-cut",
        retryable: false,
        detail: "no_state",
      });
    },
  };
  return probe;
});

interface Rig {
  readonly textCalls: string[];
  readonly notices: string[];
  ctx: ExtensionContext | undefined;
}

interface SessionHolder {
  session: AgentSession | undefined;
}

interface SettledHolder {
  ctx: ExtensionContext | undefined;
}

function rigExtension(rig: Rig, settingsFile: string) {
  return (pi: ExtensionAPI): void => {
    pi.on("session_start", (_event, ctx) => {
      rig.ctx = ctx;
      ctx.ui.notify = (message) => {
        rig.notices.push(message);
      };
    });
    registerCompaction(pi, {
      retryPolicy: { enabled: false, maxRetries: 0, baseDelayMs: 0, maxAgentDelayMs: 0 },
      compactionPolicy: () => ({ keepRecentTokens: 1, reserveTokens: 0 }),
      background: {
        settingsPaths: () => [settingsFile],
        createTextSummarizer: (model: Model<Api>): TextSummarizer => ({
          scope: { provider: model.provider, model: model.id, baseUrl: model.baseUrl },
          summarize: (request) => {
            rig.textCalls.push(request.promptText);
            return Promise.reject(
              new Error("a Codex-owned session must never be summarized on the text lane"),
            );
          },
        }),
      },
    });
  };
}

interface RetiredDeferral {
  readonly notice: string;
  readonly reason: string;
}

const REMOVED_DEFERRAL: RetiredDeferral = {
  notice: "compaction deferred until the next prompt",
  reason: "deferred-until-prompt",
};

function assertNotDeferred(
  host: { readonly manager: { getEntries(): SessionEntry[] } },
  rig: Rig,
): void {
  assert.deepEqual(
    rig.notices.filter((notice) => notice.includes(REMOVED_DEFERRAL.notice)),
    [],
    "no deferral notice",
  );
  const records = laneRecordsOf(host.manager.getEntries()).filter(
    (record) => record.route === "manual" || record.reason === REMOVED_DEFERRAL.reason,
  );
  assert.deepEqual(records, [], "no manual-route journal record");
}

async function settle(): Promise<void> {
  for (let tick = 0; tick < 20; tick++) await new Promise((resolve) => setTimeout(resolve, 5));
}

for (const instructions of [undefined, "focus on the plan"]) {
  test(`a Codex-owned main session's manual compaction never uses the text lane (instructions: ${String(instructions)})`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "choco-pi-codex-manual-"));
    const settingsFile = join(dir, "background-compaction.json");
    await writeFile(
      settingsFile,
      JSON.stringify({ enabled: true, text: true, codexNative: true, anthropicNative: false }),
    );
    codexAttempts.length = 0;
    const rig: Rig = { textCalls: [], notices: [], ctx: undefined };
    const host = await createHost({
      dir,
      modelIdentity: { api: "openai-codex-responses", provider: "openai-codex", id: "gpt-6-luna" },
      respond: (index) => Promise.resolve(reply(`R${index}`)),
      extensions: [rigExtension(rig, settingsFile)],
    });
    try {
      const ownerKey = mainOwnerKey(host.manager.getSessionId());
      await host.session.prompt("CODEX-MAIN-GO");
      assert.ok(getCoordinator(ownerKey), "the main owner has a coordinator");
      await host.session.compact(instructions);
      assert.equal(compactionEntries(host.manager.getBranch()).length, 1, "ran at once");
      await host.session.prompt("CODEX-MAIN-NEXT");
      assert.deepEqual(rig.textCalls, [], "no text preparation for a Codex-owned session");
      const candidates = host.manager
        .getBranch()
        .filter(
          (entry) => entry.type === "custom" && entry.customType === "choco-compaction-candidate",
        );
      assert.deepEqual(candidates, [], "no candidate record");
      assert.ok(host.summarizerCalls.length > 0, "the foreground compaction ran");
      assert.equal(compactionEntries(host.manager.getBranch()).length, 1);
      assert.equal(
        rig.notices.some((notice) => notice.includes("continuing in the background")),
        false,
        "the manual route did not take the request over",
      );
      assertNotDeferred(host, rig);
    } finally {
      await host.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });
}
function installEligibility(native: boolean): string[] {
  const consulted: string[] = [];
  Object.defineProperty(globalThis, CODEX_ELIGIBILITY_SLOT, {
    value: {
      version: 1,
      revision: 0,
      isNativeCompactionOwner: (model: CodexEligibilityModel) => {
        consulted.push(`${model.provider}/${model.id}`);
        return native && model.provider === "openai-codex";
      },
      subscribe: () => () => undefined,
    },
    configurable: true,
  });
  return consulted;
}

test("with no sidecar the derived default binds the Codex lane through the eligibility slot; manual compaction still never uses text", async () => {
  const dir = await mkdtemp(join(tmpdir(), "choco-pi-codex-derived-"));
  const absentSidecar = join(dir, "absent-background-compaction.json");
  const consulted = installEligibility(true);
  codexAttempts.length = 0;
  const factoryCallsBefore = codexFactory.calls;
  const rig: Rig = { textCalls: [], notices: [], ctx: undefined };
  const host = await createHost({
    dir,
    contextWindow: 100_000,
    modelIdentity: { api: "openai-codex-responses", provider: "openai-codex", id: "gpt-6-luna" },
    respond: (index) => Promise.resolve(reply(`R${index}`, { usageInput: 90_000 })),
    extensions: [rigExtension(rig, absentSidecar)],
  });
  try {
    const ownerKey = mainOwnerKey(host.manager.getSessionId());
    await host.session.prompt("CODEX-DERIVED-GO");
    assert.ok(getCoordinator(ownerKey), "the derived defaults enabled the background owner");
    const deadline = Date.now() + 3_000;
    while (codexAttempts.length === 0 && Date.now() < deadline) await settle();
    assert.ok(consulted.includes("openai-codex/gpt-6-luna"), "ownership asked the slot");
    assert.ok(codexFactory.calls > factoryCallsBefore, "the Codex lane was resolved");
    assert.ok(
      codexAttempts.includes("isLegalCut"),
      `the threshold request went to the Codex lane: ${JSON.stringify(getCoordinator(ownerKey)?.status())}`,
    );
    assert.equal(getCoordinator(ownerKey)?.status().backendId, CODEX_BACKEND_SETTING_ID);
    await host.session.compact();
    await settle();
    await host.session.prompt("CODEX-DERIVED-NEXT");
    assert.deepEqual(rig.textCalls, [], "the text lane never ran for the Codex-owned session");
  } finally {
    Reflect.deleteProperty(globalThis, CODEX_ELIGIBILITY_SLOT);
    await host.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("control: the slot, not the snapshot, decides; an ineligible slot keeps the Codex lane unselected", async () => {
  const dir = await mkdtemp(join(tmpdir(), "choco-pi-codex-derived-off-"));
  const consulted = installEligibility(false);
  codexAttempts.length = 0;
  const rig: Rig = { textCalls: [], notices: [], ctx: undefined };
  const host = await createHost({
    dir,
    contextWindow: 100_000,
    modelIdentity: { api: "openai-codex-responses", provider: "openai-codex", id: "gpt-6-luna" },
    respond: (index) => Promise.resolve(reply(`R${index}`, { usageInput: 90_000 })),
    extensions: [rigExtension(rig, join(dir, "absent-background-compaction.json"))],
  });
  try {
    const ownerKey = mainOwnerKey(host.manager.getSessionId());
    await host.session.prompt("CODEX-DERIVED-OFF-GO");
    const deadline = Date.now() + 3_000;
    while (rig.textCalls.length === 0 && Date.now() < deadline) await settle();
    assert.ok(consulted.includes("openai-codex/gpt-6-luna"));
    assert.deepEqual(codexAttempts, [], "the Codex lane was not selected");
    assert.equal(getCoordinator(ownerKey)?.status().backendId, "text");
  } finally {
    Reflect.deleteProperty(globalThis, CODEX_ELIGIBILITY_SLOT);
    await host.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

type CapOrder = "after" | "before" | "after-await";

interface DeferredPromptProbe {
  readonly preflight: string[];
  deferredPrompt: Promise<void> | undefined;
  deferredFailure: unknown;
  compactions: number;
  capSettled: string | undefined;
}

function slowForegroundCompaction(probe: DeferredPromptProbe) {
  return (pi: ExtensionAPI): void => {
    pi.on("session_before_compact", async () => {
      probe.compactions += 1;
      await new Promise((resolve) => setTimeout(resolve, 50));
      return undefined;
    });
  };
}

function contextCapDriver(capOrder: CapOrder, holder: SessionHolder, probe: DeferredPromptProbe) {
  return (pi: ExtensionAPI): void => {
    if (capOrder === "after-await") {
      pi.on("agent_settled", async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    }
    pi.on("agent_settled", (_event, ctx) => {
      const session = holder.session;
      if (session === undefined || probe.deferredPrompt !== undefined) return;
      ctx.compact({
        onComplete: () => {
          probe.capSettled = "complete";
        },
        onError: (error) => {
          probe.capSettled = `error: ${error.message}`;
        },
      });
      probe.deferredPrompt = session
        .prompt("NEXT-PROMPT", {
          source: "rpc",
          preflightResult: (disposition) => {
            probe.preflight.push(disposition);
          },
        })
        .catch((cause: unknown) => {
          probe.deferredFailure = cause;
        });
    });
    pi.on("agent_settled", async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  };
}

async function waitForPreflight(probe: DeferredPromptProbe): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (probe.preflight.length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

for (const capOrder of ["after", "before", "after-await"] as const) {
  test(`a prompt deferred during agent_settled is not lost to a context-cap compaction (cap loads ${capOrder})`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "choco-pi-codex-settled-"));
    const settingsFile = join(dir, "background-compaction.json");
    await writeFile(
      settingsFile,
      JSON.stringify({ enabled: true, text: true, codexNative: true, anthropicNative: false }),
    );
    const rig: Rig = { textCalls: [], notices: [], ctx: undefined };
    const holder: SessionHolder = { session: undefined };
    const probe: DeferredPromptProbe = {
      preflight: [],
      deferredPrompt: undefined,
      deferredFailure: undefined,
      compactions: 0,
      capSettled: undefined,
    };
    const slowForeground = slowForegroundCompaction(probe);
    const contextCapAndDriver = contextCapDriver(capOrder, holder, probe);
    const host = await createHost({
      dir,
      modelIdentity: { api: "openai-codex-responses", provider: "openai-codex", id: "gpt-6-luna" },
      respond: (index) => Promise.resolve(reply(`R${index}`)),
      extensions:
        capOrder === "before"
          ? [contextCapAndDriver, rigExtension(rig, settingsFile), slowForeground]
          : [rigExtension(rig, settingsFile), slowForeground, contextCapAndDriver],
    });
    holder.session = host.session;
    let firstFailure: unknown;
    try {
      await host.session.prompt("FIRST").catch((cause: unknown) => {
        firstFailure = cause;
      });
      await waitForPreflight(probe);
      assert.equal(
        firstFailure,
        undefined,
        "no deferred-prompt failure leaked into the settled run",
      );
      assert.deepEqual(probe.preflight.length, 1, "the deferred prompt reached preflight");
      await probe.deferredPrompt;
      assert.equal(probe.deferredFailure, undefined);
      await host.session.waitForIdle();
      assert.equal(probe.compactions, 1, "the context-cap compaction ran once");
      assert.equal(
        probe.capSettled,
        "complete",
        "the cap's callback was answered by the compaction",
      );
      assert.equal(compactionEntries(host.manager.getBranch()).length, 1);
      const next = host.calls.find((call) => mentions(call, "NEXT-PROMPT"));
      assert.ok(next, "the deferred prompt reached the provider");
      assert.ok(mentions(next, "HOST-SUMMARY"), "after the compaction it waited for");
      assert.deepEqual(rig.textCalls, []);
      assertNotDeferred(host, rig);
    } finally {
      await host.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });
}
async function withCountingHost(
  extra: (pi: ExtensionAPI) => void,
  run: (
    host: Awaited<ReturnType<typeof createHost>>,
    counts: { compactions: number },
    rig: Rig,
  ) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "choco-pi-codex-window-"));
  const settingsFile = join(dir, "background-compaction.json");
  await writeFile(
    settingsFile,
    JSON.stringify({ enabled: true, text: true, codexNative: true, anthropicNative: false }),
  );
  const counts = { compactions: 0 };
  const counting = (pi: ExtensionAPI): void => {
    pi.on("session_before_compact", () => {
      counts.compactions += 1;
      return undefined;
    });
  };
  const rig: Rig = { textCalls: [], notices: [], ctx: undefined };
  const host = await createHost({
    dir,
    modelIdentity: { api: "openai-codex-responses", provider: "openai-codex", id: "gpt-6-luna" },
    respond: (index) => Promise.resolve(reply(`R${index}`)),
    extensions: [rigExtension(rig, settingsFile), counting, extra],
  });
  try {
    await run(host, counts, rig);
    assert.deepEqual(rig.textCalls, []);
  } finally {
    await host.dispose();
    await rm(dir, { recursive: true, force: true });
  }
}

function compactOutcome(ctx: ExtensionContext): Promise<string> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      resolve("pending");
    }, 1_000);
    ctx.compact({
      onComplete: () => {
        clearTimeout(timer);
        resolve("complete");
      },
      onError: (error) => {
        clearTimeout(timer);
        resolve(`error: ${error.message}`);
      },
    });
  });
}

const NATIVE_STRATEGY = "openai-responses-compaction-v2";

function nativeForeground(pi: ExtensionAPI): void {
  pi.on("session_before_compact", (event) => ({
    compaction: {
      summary: "[OpenAI native compaction checkpoint]",
      firstKeptEntryId: event.preparation.firstKeptEntryId,
      tokensBefore: event.preparation.tokensBefore,
      details: { strategy: NATIVE_STRATEGY, provider: "openai-codex" },
    },
  }));
}

for (const instructions of [undefined, "FOCUS-MARKER"]) {
  test(`an idle RPC compact after the run settled runs the native foreground compaction at once (instructions: ${String(instructions)})`, async () => {
    await withCountingHost(nativeForeground, async (host, counts, rig) => {
      await host.session.prompt("FIRST");
      await host.session.waitForIdle();
      const events: string[] = [];
      const unsubscribe = host.session.subscribe((event) => {
        if (event.type === "compaction_start" || event.type === "compaction_end")
          events.push(`${event.type}:${event.reason}`);
      });
      const result = await host.session.compact(instructions);
      unsubscribe();
      assert.deepEqual(events, ["compaction_start:manual", "compaction_end:manual"]);
      assert.deepEqual(result?.details, { strategy: NATIVE_STRATEGY, provider: "openai-codex" });
      assert.equal(counts.compactions, 1, "ran before the RPC answered");
      const entries = compactionEntries(host.manager.getBranch());
      assert.equal(entries.length, 1);
      assert.deepEqual(entries[0]?.details, {
        strategy: NATIVE_STRATEGY,
        provider: "openai-codex",
      });
      assertNotDeferred(host, rig);
      await host.session.prompt("AFTER-RPC-COMPACT");
      assert.equal(counts.compactions, 1, "nothing left for the next prompt");
    });
  });
}

test("a settled ctx retained until an input handler compacts at once", async () => {
  const settled: SettledHolder = { ctx: undefined };
  let probe: Promise<string> | undefined;
  await withCountingHost(
    (pi) => {
      pi.on("agent_settled", (_event, ctx) => {
        settled.ctx ??= ctx;
      });
      pi.on("input", (event) => {
        if (event.text !== "PROBE" || settled.ctx === undefined) return { action: "continue" };
        probe = compactOutcome(settled.ctx);
        return { action: "handled" };
      });
    },
    async (host, counts, rig) => {
      await host.session.prompt("FIRST");
      await host.session.prompt("PROBE");
      assert.ok(probe);
      assert.equal(await probe, "complete", "not deferred to a later prompt");
      assert.equal(counts.compactions, 1);
      assertNotDeferred(host, rig);
    },
  );
});

test("a compact during a run started without input (turn_start) is never deferred", async () => {
  const settled: SettledHolder = { ctx: undefined };
  let probe: Promise<string> | undefined;
  await withCountingHost(
    (pi) => {
      pi.on("agent_settled", (_event, ctx) => {
        settled.ctx ??= ctx;
      });
      pi.on("turn_start", () => {
        if (settled.ctx === undefined || probe !== undefined) return;
        probe = compactOutcome(settled.ctx);
      });
    },
    async (host, counts, rig) => {
      await host.session.prompt("FIRST");
      await host.session.sendCustomMessage(
        { customType: "probe", content: "CUSTOM-TURN", display: false },
        { triggerTurn: true },
      );
      await host.session.waitForIdle();
      assert.ok(probe);
      assert.equal(await probe, "complete", "not deferred to a later prompt");
      assert.equal(counts.compactions, 1);
      assertNotDeferred(host, rig);
    },
  );
});

async function waitUntil(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

for (const drain of ["command-first", "handled-first"] as const) {
  test(`a compact while deferred prompts drain runs at once, and the next prompt waits for it (${drain})`, async () => {
    const gate = { entered: false, release: (): void => undefined };
    const released = new Promise<void>((resolve) => {
      gate.release = resolve;
    });
    const holder: SessionHolder = { session: undefined };
    const queued = { done: false };
    const compactionEvents: string[] = [];
    const atDrainedInput: string[][] = [];
    await withCountingHost(
      (pi) => {
        pi.registerCommand("hold", {
          description: "an extension command that is still running when compact() is called",
          handler: async () => {
            gate.entered = true;
            await released;
          },
        });
        pi.on("input", (event) => {
          if (event.text === "DRAINED-NEXT") atDrainedInput.push([...compactionEvents]);
          return event.text === "HANDLED-AT-INPUT" ? { action: "handled" } : { action: "continue" };
        });
        pi.on("agent_settled", async () => {
          const session = holder.session;
          if (session === undefined || queued.done) return;
          queued.done = true;
          if (drain === "handled-first") await session.prompt("HANDLED-AT-INPUT");
          await session.prompt("/hold");
          await session.prompt("DRAINED-NEXT");
        });
        pi.on("session_before_compact", async () => {
          await new Promise((resolve) => setTimeout(resolve, 100));
          return undefined;
        });
      },
      async (host, counts, rig) => {
        holder.session = host.session;
        host.session.subscribe((event) => {
          if (event.type === "compaction_start" || event.type === "compaction_end")
            compactionEvents.push(`${event.type}:${event.reason}`);
        });
        let failure: unknown;
        const first = host.session.prompt("FIRST").catch((cause: unknown) => {
          failure = cause;
        });
        await waitUntil(() => gate.entered, "the deferred /hold command");
        const compacted = host.session.compact();
        await waitUntil(() => compactionEvents.length > 0, "the host compaction started");
        gate.release();
        const result = await compacted;
        assert.ok(result?.summary.includes("HOST-SUMMARY"), "compacted inside the RPC compact");
        assert.equal(counts.compactions, 1, "the compaction ran once");
        assert.equal(compactionEntries(host.manager.getBranch()).length, 1);
        await first;
        await host.session.waitForIdle();
        assert.equal(failure, undefined, "the drained prompt was not rejected");
        assert.deepEqual(compactionEvents, ["compaction_start:manual", "compaction_end:manual"]);
        assert.deepEqual(
          atDrainedInput,
          [["compaction_start:manual", "compaction_end:manual"]],
          "the drained prompt waited for the compaction to end",
        );
        const next = host.calls.find((call) => mentions(call, "DRAINED-NEXT"));
        assert.ok(next, "the drained prompt reached the provider");
        assert.ok(mentions(next, "HOST-SUMMARY"), "and was sent after the compaction");
        assert.equal(counts.compactions, 1, "nothing ran at the next prompt");
        assertNotDeferred(host, rig);
      },
    );
  });
}
