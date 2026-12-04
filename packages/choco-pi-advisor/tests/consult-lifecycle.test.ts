import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import advisorExtension from "../src/index.ts";
import {
  FixtureModelRegistry,
  loadFixtureExtension,
  makeExtensionToolContext,
  makeReadonlySessionManager,
  testModel,
} from "../../../tests/helpers/host-fixtures.ts";

const MANAGER_SLOT = Symbol.for("pi-subagents:manager");
const ADVISOR_MODEL = testModel("fixture", "advisor-model");

class ShutdownOnFindRegistry extends FixtureModelRegistry {
  #finds = 0;
  readonly #shutdownAtFind: number;
  readonly #shutdown: () => void;

  constructor(shutdownAtFind: number, shutdown: () => void) {
    super([ADVISOR_MODEL]);
    this.#shutdownAtFind = shutdownAtFind;
    this.#shutdown = shutdown;
  }

  override find(provider: string, modelId: string): Model<Api> | undefined {
    this.#finds += 1;
    if (this.#finds === this.#shutdownAtFind) queueMicrotask(this.#shutdown);
    return super.find(provider, modelId);
  }
}

type GapProbe = { branchReads: number; spawns: number; text: string };

async function consultAcrossShutdown(gap: "settings" | "model"): Promise<GapProbe> {
  const agentDir = await mkdtemp(join(tmpdir(), "advisor-lifecycle-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousManager = Object.getOwnPropertyDescriptor(globalThis, MANAGER_SLOT);
  const probe: GapProbe = { branchReads: 0, spawns: 0, text: "" };
  try {
    process.env.PI_CODING_AGENT_DIR = agentDir;
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({ chocoPi: { advisor: { enabled: true, model: "fixture/advisor-model" } } }),
    );
    Object.defineProperty(globalThis, MANAGER_SLOT, {
      configurable: true,
      value: {
        spawnInternal: () => {
          probe.spawns += 1;
          return "advisor-run";
        },
        getRecord: () => undefined,
      },
    });
    const loaded = await loadFixtureExtension(advisorExtension);
    const ctx: ExtensionToolContext = makeExtensionToolContext({
      sessionManager: makeReadonlySessionManager({
        getBranch: () => {
          probe.branchReads += 1;
          return [];
        },
      }),
    });
    const shutdown = (): void => {
      void loaded.handler("session_shutdown")({ type: "session_shutdown" }, ctx);
    };
    ctx.modelRegistry = new ShutdownOnFindRegistry(gap === "model" ? 2 : 0, shutdown);
    if (gap === "settings") {
      Object.defineProperty(ctx, "hasUI", {
        get: () => {
          queueMicrotask(shutdown);
          return false;
        },
      });
    }
    const result = await loaded
      .tool("advisor")
      .execute("call", { question: "q" }, undefined, undefined, ctx);
    const [first] = result.content;
    probe.text = first?.type === "text" ? first.text : "";
    return probe;
  } finally {
    if (previousManager) Object.defineProperty(globalThis, MANAGER_SLOT, previousManager);
    else Reflect.deleteProperty(globalThis, MANAGER_SLOT);
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(agentDir, { recursive: true, force: true });
  }
}

test("a consult whose session ends after its settings load reads no branch", async () => {
  const probe = await consultAcrossShutdown("settings");
  assert.equal(probe.text, "advisor consult failed: session ended");
  assert.equal(probe.branchReads, 0);
  assert.equal(probe.spawns, 0);
});

test("a consult whose session ends after model selection starts no child", async () => {
  const probe = await consultAcrossShutdown("model");
  assert.equal(probe.text, "advisor consult failed: session ended");
  assert.equal(probe.branchReads, 1);
  assert.equal(probe.spawns, 0);
});
