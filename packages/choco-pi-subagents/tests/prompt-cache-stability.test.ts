import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type BeforeAgentStartEventResult,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import toolSearch from "../../../profile/extensions/tool-search.ts";
import { registerAgents } from "../src/agent-types.ts";
import {
  inChildSessionContext,
  isChildSessionId,
  runInChildSessionContext,
} from "../src/child-context.ts";
import { buildAgentPrompt, buildSubagentRuntimeContext } from "../src/prompts.ts";
import {
  registerSubagentCacheTtlExtension,
  stripAnthropicMessageOneHourTtl,
  type CacheTtlExtensionRegistrar,
  type CacheTtlRequestContext,
  type CacheTtlRequestEvent,
} from "../src/runner/cache-ttl-bridge.ts";
import {
  createAndBindChildSession,
  prepareAgentResourceLoader,
} from "../src/runner/loader-setup.ts";
import { captureMainSessionFork } from "../src/runner/main-session-fork.ts";
import {
  registerSubagentRuntimeContextReanchorExtension,
  type RuntimeContextReanchorContext,
  type RuntimeContextReanchorEvent,
  type RuntimeContextReanchorExtensionRegistrar,
} from "../src/runner/runtime-context-reanchor.ts";
import { executeChildSession, resumeAgent } from "../src/runner/session-execution.ts";
import type { AgentConfig } from "../src/types.ts";
import { createSdkFixture } from "./sdk-fixture.ts";
import { promiseFrom } from "../src/promise-from.ts";

const BASE_CONFIG: AgentConfig = {
  name: "implementer",
  description: "implementer",
  extensions: true,
  skills: false,
  systemPrompt: "Implement the assigned unit.",
  promptMode: "append",
};

test("same-role spawns in different worktrees produce byte-identical systemPrompt and strip parent code_mode_tools", () => {
  const parentPrompt = [
    "Follow the <code_mode_tools> system block for routing.",
    "",
    "<code_mode_tools>",
    "Pi tools callable in exec:",
    "mcp_out_of_scope_tool({}): should not leak",
    "</code_mode_tools>",
    "Current shell: /bin/zsh",
  ].join("\n");

  for (const promptMode of ["append", "replace"] as const) {
    const cfg: AgentConfig = { ...BASE_CONFIG, promptMode };
    const first = buildAgentPrompt(
      cfg,
      "/tmp/wt-alpha",
      { isGitRepo: true, branch: "feat/alpha", platform: "darwin" },
      parentPrompt,
      {
        worktreeBase: "/repo/a",
        scratchLine: "Scratch directory: /tmp/choco-pi/session-a/",
        identity: { agentId: "id-1", alias: "unit-a", type: "implementer", depth: 1, maxDepth: 2 },
      },
    );
    const second = buildAgentPrompt(
      cfg,
      "/tmp/wt-beta",
      { isGitRepo: true, branch: "feat/beta", platform: "darwin" },
      parentPrompt,
      {
        worktreeBase: "/repo/b",
        scratchLine: "Scratch directory: /tmp/choco-pi/session-b/",
        identity: { agentId: "id-2", alias: "unit-b", type: "implementer", depth: 1, maxDepth: 2 },
      },
    );
    assert.equal(first, second);
    assert.equal(first.includes("mcp_out_of_scope_tool"), false);
    assert.equal(first.includes("id-1"), false);
    assert.equal(first.includes("unit-a"), false);
    assert.equal(first.includes("/tmp/wt-alpha"), false);
    assert.equal(first.includes("feat/alpha"), false);
    assert.equal(first.includes("session-a"), false);
    assert.equal(first.includes("/repo/a"), false);
    assert.match(first, /<worktree_isolation>/);
    if (promptMode === "append") {
      assert.match(first, /Follow the <code_mode_tools> system block for routing\./);
      assert.match(first, /Current shell: \/bin\/zsh/);
    }
  }
});

test("executeChildSession prepends runtime context on fresh run and omits it on resume", async () => {
  const fixture = await createSdkFixture();
  const received: string[] = [];
  fixture.session.prompt = (text: string) =>
    promiseFrom(() => {
      received.push(text);
    });
  try {
    const runtimeContext = buildSubagentRuntimeContext({
      cwd: "/tmp/wt-1",
      env: { isGitRepo: true, branch: "feat/one", platform: "darwin" },
      worktreeBase: "/repo",
      scratchLine: "Scratch directory: /tmp/choco-pi/root-1/",
      identity: { agentId: "ag-1", alias: "worker-1", type: "implementer", depth: 1, maxDepth: 2 },
    });
    const baseOptions = { pi: fixture.pi };

    await executeChildSession(fixture.ctx, "implementer", "Do the task", baseOptions, {
      session: fixture.session,
      childCompaction: undefined,
      scratchNotice: undefined,
      runtimeContext,
    });
    await executeChildSession(
      fixture.ctx,
      "implementer",
      "Resumed from file",
      { ...baseOptions, resumeSessionFile: "/tmp/session.jsonl" },
      {
        session: fixture.session,
        childCompaction: undefined,
        scratchNotice: undefined,
        runtimeContext,
      },
    );
    await resumeAgent(fixture.session, "Follow-up turn");
  } finally {
    fixture.session.dispose();
  }

  assert.equal(received.length, 3);
  assert.match(
    received[0] ?? "",
    /^<subagent_runtime_context>[\s\S]*<\/subagent_runtime_context>\n\nDo the task$/,
  );
  assert.match(received[0] ?? "", /Self: @worker-1 \(id=ag-1, type=implementer, depth=1\/2\)/);
  assert.match(received[0] ?? "", /Working directory: \/tmp\/wt-1/);
  assert.match(received[0] ?? "", /Branch: feat\/one/);
  assert.match(received[0] ?? "", /Worktree base: \/repo/);
  assert.match(received[0] ?? "", /Scratch directory: \/tmp\/choco-pi\/root-1\//);
  assert.equal(received[1], "Resumed from file");
  assert.equal(received[2], "Follow-up turn");
});

test("cache-ttl-bridge strips 1h ttl from Anthropic messages while keeping tools and system 1h", () => {
  type BeforeRequestHandler = (
    event: CacheTtlRequestEvent,
    ctx: CacheTtlRequestContext,
  ) => ReturnType<typeof stripAnthropicMessageOneHourTtl>;
  let handler: BeforeRequestHandler | undefined;
  const registrar: CacheTtlExtensionRegistrar = {
    on: (event, fn) => {
      if (event === "before_provider_request") handler = fn;
    },
  };
  registerSubagentCacheTtlExtension(registrar);
  assert.ok(handler);

  const payload = {
    tools: [{ name: "read", cache_control: { type: "ephemeral", ttl: "1h" } }],
    system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral", ttl: "1h" } }],
    messages: [
      {
        role: "user",
        cache_control: { type: "ephemeral", ttl: "1h" },
        content: [
          { type: "text", text: "hello", cache_control: { type: "ephemeral", ttl: "1h" } },
          {
            type: "tool_result",
            tool_use_id: "t1",
            content: [
              { type: "text", text: "ok", cache_control: { type: "ephemeral", ttl: "1h" } },
            ],
          },
        ],
      },
    ],
  };
  const snapshot = structuredClone(payload);

  const nonAnthropic = handler({ payload }, { model: { provider: "openai" } });
  assert.equal(nonAnthropic, undefined);

  const rewritten = handler({ payload }, { model: { provider: "anthropic" } });
  assert.deepEqual(payload, snapshot);
  assert.deepEqual(rewritten, {
    tools: [{ name: "read", cache_control: { type: "ephemeral", ttl: "1h" } }],
    system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral", ttl: "1h" } }],
    messages: [
      {
        role: "user",
        cache_control: { type: "ephemeral" },
        content: [
          { type: "text", text: "hello", cache_control: { type: "ephemeral" } },
          {
            type: "tool_result",
            tool_use_id: "t1",
            content: [{ type: "text", text: "ok", cache_control: { type: "ephemeral" } }],
          },
        ],
      },
    ],
  });
  assert.equal(stripAnthropicMessageOneHourTtl(rewritten), undefined);
});

test("prepareAgentResourceLoader registers subagent-cache-ttl only on fresh un-forked runs", async () => {
  const fixture = await createSdkFixture();
  try {
    const capturedNames: string[][] = [];
    const captureLoader = (
      opts: ConstructorParameters<typeof DefaultResourceLoader>[0],
    ): DefaultResourceLoader => {
      capturedNames.push((opts?.extensionFactories ?? []).map((f) => f.name ?? ""));
      return new DefaultResourceLoader({
        ...opts,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        extensionFactories: [],
      });
    };

    await prepareAgentResourceLoader(fixture.ctx, "general-purpose", {
      pi: fixture.pi,
      isolated: true,
      createResourceLoader: captureLoader,
    });
    await prepareAgentResourceLoader(fixture.ctx, "general-purpose", {
      pi: fixture.pi,
      isolated: true,
      resumeSessionFile: "/tmp/resumed.jsonl",
      createResourceLoader: captureLoader,
    });
    await prepareAgentResourceLoader(fixture.ctx, "general-purpose", {
      pi: fixture.pi,
      isolated: true,
      readOnly: true,
      mainSessionFork: captureMainSessionFork(fixture.ctx),
      createResourceLoader: captureLoader,
    });

    assert.equal(capturedNames[0]?.includes("subagent-cache-ttl"), true);
    assert.equal(capturedNames[1]?.includes("subagent-cache-ttl"), false);
    assert.equal(capturedNames[2]?.includes("subagent-cache-ttl"), false);
    assert.equal(capturedNames[0]?.includes("subagent-runtime-context-reanchor"), true);
    assert.equal(capturedNames[1]?.includes("subagent-runtime-context-reanchor"), true);
    assert.equal(capturedNames[2]?.includes("subagent-runtime-context-reanchor"), false);
  } finally {
    fixture.session.dispose();
  }
});

test("subagent-runtime-context-reanchor injects once per compaction epoch without pre-compaction overhead", () => {
  type BeforeStartHandler = (
    event: RuntimeContextReanchorEvent,
    ctx: RuntimeContextReanchorContext,
  ) => BeforeAgentStartEventResult | undefined;
  let handler: BeforeStartHandler | undefined;
  const registrar: RuntimeContextReanchorExtensionRegistrar = {
    on: (event, fn) => {
      if (event === "before_agent_start") handler = fn;
    },
  };
  const runtimeContext = buildSubagentRuntimeContext({
    cwd: "/tmp/wt-reanchor",
    env: { isGitRepo: true, branch: "feat/reanchor", platform: "darwin" },
    worktreeBase: "/repo",
    scratchLine: "Scratch directory: /tmp/choco-pi/root-reanchor/",
    identity: { agentId: "ag-r", alias: "worker-r", type: "implementer", depth: 1, maxDepth: 2 },
  });
  registerSubagentRuntimeContextReanchorExtension(registrar, runtimeContext);
  assert.ok(handler);

  const sessionManager = SessionManager.inMemory("/tmp/wt-reanchor");
  const firstUserId = sessionManager.appendMessage({
    role: "user",
    content: `${runtimeContext}\n\nDo the task`,
    timestamp: 1,
  });
  assert.equal(handler({}, { sessionManager }), undefined);

  sessionManager.appendCompaction("summary", firstUserId, 1000);
  const reinjected = handler({}, { sessionManager });
  assert.deepEqual(reinjected, {
    message: {
      customType: "subagent-runtime-context",
      content: runtimeContext,
      display: false,
    },
  });

  sessionManager.appendCustomMessageEntry("subagent-runtime-context", runtimeContext, false);
  assert.equal(handler({}, { sessionManager }), undefined);

  const secondUserId = sessionManager.appendMessage({
    role: "user",
    content: "Continue working",
    timestamp: 2,
  });
  sessionManager.appendCompaction("second summary", secondUserId, 2000);
  assert.deepEqual(handler({}, { sessionManager }), {
    message: {
      customType: "subagent-runtime-context",
      content: runtimeContext,
      display: false,
    },
  });
});

const MANAGER_SLOT = Symbol.for("pi-subagents:manager");
const PI_BASE_TOOLS = ["read", "bash", "edit", "write"];

async function withChildProbe(run: () => Promise<void>): Promise<void> {
  const previous = Object.getOwnPropertyDescriptor(globalThis, MANAGER_SLOT);
  Object.defineProperty(globalThis, MANAGER_SLOT, {
    configurable: true,
    writable: true,
    value: { isChildSessionContext: inChildSessionContext, isChildSessionId },
  });
  try {
    await run();
  } finally {
    if (previous) Object.defineProperty(globalThis, MANAGER_SLOT, previous);
    else Reflect.deleteProperty(globalThis, MANAGER_SLOT);
  }
}

test("tool-search registers no tools or handlers while loading a child session", async () => {
  await withChildProbe(async () => {
    const cwd = process.cwd();
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir: cwd,
      settingsManager: SettingsManager.inMemory({}),
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [toolSearch],
    });
    await runInChildSessionContext(() => loader.reload());
    const [extension] = loader.getExtensions().extensions;
    assert.ok(extension);
    assert.deepEqual([...extension.handlers.keys()], []);
    assert.deepEqual([...extension.tools.keys()], []);
  });
});

test("child tool scope keeps tools a session_start hook deactivated and admits pi-inactive built-ins", async () => {
  const fixture = await createSdkFixture();
  let childSession: Awaited<ReturnType<typeof createAndBindChildSession>>["session"] | undefined;
  const codeMode: ExtensionFactory = (childPi) => {
    childPi.on("session_start", () => {
      childPi.setActiveTools(
        childPi.getActiveTools().filter((name) => name !== "read" && name !== "bash"),
      );
    });
  };
  try {
    await withChildProbe(async () => {
      const options = {
        pi: fixture.pi,
        createResourceLoader: (opts: ConstructorParameters<typeof DefaultResourceLoader>[0]) =>
          new DefaultResourceLoader({
            ...opts,
            noExtensions: true,
            noSkills: true,
            noPromptTemplates: true,
            noThemes: true,
            noContextFiles: true,
            extensionFactories: [toolSearch, codeMode],
          }),
      };
      const loaded = await prepareAgentResourceLoader(fixture.ctx, "general-purpose", options);
      const prepared = await createAndBindChildSession(
        fixture.ctx,
        "general-purpose",
        options,
        loaded,
      );
      childSession = prepared.session;
      await new Promise<void>((done) => {
        setImmediate(done);
      });
      const active = prepared.session.getActiveToolNames();
      assert.equal(active.includes("read"), false);
      assert.equal(active.includes("bash"), false);
      assert.equal(active.includes("grep"), true);
    });
  } finally {
    childSession?.dispose();
    fixture.session.dispose();
  }
});

function startingToolsProbe(starting: string[][]): ExtensionFactory {
  return (childPi) => {
    childPi.on("session_start", () => {
      const active = childPi.getActiveTools();
      starting.push(active.filter((name) => PI_BASE_TOOLS.includes(name)).sort());
      childPi.setActiveTools(active.filter((name) => !PI_BASE_TOOLS.includes(name)));
    });
  };
}

async function reopenedStartingTools(type: string): Promise<string[][]> {
  const directory = await mkdtemp(join(tmpdir(), "choco-pi-reopened-child-"));
  const fixture = await createSdkFixture();
  const starting: string[][] = [];
  const open = async (resumeSessionFile?: string) => {
    const options = {
      pi: fixture.pi,
      ...(resumeSessionFile !== undefined && { resumeSessionFile }),
      createResourceLoader: (opts: ConstructorParameters<typeof DefaultResourceLoader>[0]) =>
        new DefaultResourceLoader({
          ...opts,
          noExtensions: true,
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
          extensionFactories: [startingToolsProbe(starting)],
        }),
    };
    const loaded = await prepareAgentResourceLoader(fixture.ctx, type, options);
    return createAndBindChildSession(fixture.ctx, type, options, loaded);
  };
  try {
    await withChildProbe(async () => {
      const first = await open();
      const declared = first.session.getActiveToolNames();
      const toolsAdded = first.session
        .getAllTools()
        .filter((tool) => declared.includes(tool.name))
        .map(({ name, description, parameters }) => ({ name, description, parameters }));
      first.session.dispose();
      const manager = SessionManager.create(process.cwd(), directory);
      const sessionFile = manager.getSessionFile();
      assert.ok(sessionFile);
      manager.appendMessage({ role: "system", content: "base", toolsAdded, timestamp: 1 });
      await writeFile(
        sessionFile,
        [manager.getHeader(), ...manager.getEntries()]
          .map((entry) => `${JSON.stringify(entry)}\n`)
          .join(""),
      );
      const reopened = await open(sessionFile);
      const active = reopened.session.getActiveToolNames();
      reopened.session.dispose();
      assert.deepEqual([...active].sort(), [...declared].sort());
    });
  } finally {
    fixture.session.dispose();
    await rm(directory, { recursive: true, force: true });
  }
  return starting;
}

test("a reopened child offers extensions the starting tools of a fresh child", async () => {
  const [fresh, reopened] = await reopenedStartingTools("general-purpose");
  assert.deepEqual(fresh, ["bash", "edit", "read", "write"]);
  assert.deepEqual(reopened, fresh);
});

test("a reopened child never gains base tools its agent type denies", async () => {
  registerAgents(new Map());
  const [fresh, reopened] = await reopenedStartingTools("Explore");
  assert.deepEqual(fresh, ["bash", "read"]);
  assert.deepEqual(reopened, fresh);
});
