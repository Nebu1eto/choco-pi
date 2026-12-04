import assert from "node:assert/strict";
import test from "node:test";

import {
  createExtensionRuntime,
  createSyntheticSourceInfo,
  DefaultResourceLoader,
  SettingsManager,
  type Extension,
  type ExtensionFactory,
  type InlineExtension,
} from "@earendil-works/pi-coding-agent";

import { registerAgents } from "../src/agent-types.ts";
import { runAgent, type RunOptions } from "../src/agent-runner.ts";
import type { AgentConfig } from "../src/types.ts";
import type { NestedAgentManager } from "../src/nested-tools.ts";
import { createModellessSdk, makeExtensionAPI, makeExtensionContext } from "./sdk-fixture.ts";

type LoaderOptions = Parameters<NonNullable<RunOptions["createResourceLoader"]>>[0];
type NamedInlineFactory = Exclude<InlineExtension, ExtensionFactory>;

function isNamedInlineFactory(value: InlineExtension): value is NamedInlineFactory {
  return "factory" in value;
}

function nestedManagerFixture(): NestedAgentManager {
  const unexpected = (): never => {
    throw new Error("nested manager member not used by the loader probe");
  };
  return {
    spawn: unexpected,
    spawnAndWait: unexpected,
    getRecord: () => undefined,
    listAgents: () => [],
    getActiveCount: () => 2,
    getScheduledActiveCount: () => 1,
    getMaxConcurrent: () => 4,
    abort: () => false,
    resume: unexpected,
  };
}

function extensionAt(path: string): Extension {
  return {
    path,
    resolvedPath: path,
    sourceInfo: createSyntheticSourceInfo(path, { source: "test" }),
    handlers: new Map(),
    tools: new Map(),
    messageRenderers: new Map(),
    commands: new Map(),
    flags: new Map(),
    shortcuts: new Map(),
  };
}

function config(
  name: string,
  extensions: AgentConfig["extensions"],
  excludeExtensions?: string[],
): AgentConfig {
  return {
    name,
    description: `${name} loader probe`,
    builtinToolNames: ["read"],
    extensions,
    excludeExtensions,
    skills: false,
    systemPrompt: "loader probe",
    promptMode: "replace",
  };
}

async function captureLoaderOptions(agentConfig: AgentConfig): Promise<LoaderOptions> {
  registerAgents(new Map([[agentConfig.name, agentConfig]]));
  let captured: LoaderOptions | undefined;
  const stop = new Error("loader options captured");
  const host = await createModellessSdk();
  const pi = makeExtensionAPI(host.pi, {
    exec: () =>
      Promise.resolve({ code: 1, stdout: "", stderr: "", killed: false, truncated: false }),
  });
  const ctx = makeExtensionContext(host.ctx, {
    cwd: process.cwd(),
    getSystemPrompt: () => "parent system",
  });
  const manager = nestedManagerFixture();

  await assert.rejects(
    runAgent(ctx, agentConfig.name, "probe", {
      pi,
      nestedRuntime: {
        manager,
        parentAgentId: "parent-id",
        depth: 2,
        maxSubagentDepth: 3,
      },
      fastMode: { requested: true, source: "inherited", revision: 4 },
      createResourceLoader: (loaderOptions) => {
        captured = loaderOptions;
        throw stop;
      },
    }),
    stop,
  );
  host.session.dispose();
  assert.ok(captured, "runAgent must reach the DefaultResourceLoader options seam");
  return captured;
}

function extensionPathsAfterOverride(options: LoaderOptions): string[] {
  const extensions = [
    extensionAt("<inline:subagent-status>"),
    extensionAt("/tmp/extensions/alpha.ts"),
    extensionAt("/tmp/extensions/beta.ts"),
  ];
  const result = options.extensionsOverride?.({
    extensions,
    errors: [],
    runtime: createExtensionRuntime(),
  });
  assert.ok(result, "the allowlist or exclude must install an extension override");
  return result.extensions.map((extension) => extension.path);
}

async function invokeStatusFactory(options: LoaderOptions) {
  const inline = options.extensionFactories?.find((factory) => factory.name === "subagent-status");
  assert.ok(inline, "runAgent must pass the subagent-status factory to the child loader");
  assert.ok(isNamedInlineFactory(inline), "subagent-status must use named metadata");
  assert.equal(inline.hidden, true);
  const loader = new DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir: process.cwd(),
    settingsManager: SettingsManager.inMemory({}),
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [inline],
  });
  await loader.reload();
  const [handler] = loader
    .getExtensions()
    .extensions.flatMap((extension) => extension.handlers.get("before_agent_start") ?? []);
  assert.ok(handler, "the child inline factory must register before_agent_start");
  assert.deepEqual(await handler({ prompt: "next", systemPrompt: "system" }), {
    message: {
      customType: "subagent-status",
      content:
        "<system-reminder>Turn-start subagent snapshot (historical after this turn): 1 scheduled / cap 4; 2 in tree; inherited depth ceiling 3; current depth 2 of 3</system-reminder>",
      display: false,
    },
  });
}

test("runAgent wires child status through loader allowlists and excludes", async () => {
  try {
    const allowlist = await captureLoaderOptions(config("status-allowlist", ["alpha"]));
    assert.deepEqual(extensionPathsAfterOverride(allowlist), [
      "<inline:subagent-status>",
      "/tmp/extensions/alpha.ts",
    ]);
    await invokeStatusFactory(allowlist);

    const exclude = await captureLoaderOptions(config("status-exclude", true, ["alpha"]));
    assert.deepEqual(extensionPathsAfterOverride(exclude), [
      "<inline:subagent-status>",
      "/tmp/extensions/beta.ts",
    ]);
    await invokeStatusFactory(exclude);
  } finally {
    registerAgents(new Map());
  }
});

test("runAgent always installs fast mode before loader reload, including extensions false", async () => {
  try {
    const options = await captureLoaderOptions(config("fast-inline", false));
    assert.equal(options.noExtensions, true);
    const inline = options.extensionFactories?.find(
      (factory) => factory.name === "subagent-fast-mode",
    );
    assert.ok(inline, "fast-mode registration must be an inline loader factory");
    assert.ok(isNamedInlineFactory(inline), "fast-mode registration must use named metadata");
    assert.equal(inline.hidden, true);
  } finally {
    registerAgents(new Map());
  }
});
