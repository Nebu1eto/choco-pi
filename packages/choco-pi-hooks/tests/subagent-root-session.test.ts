import assert from "node:assert/strict";
import test from "node:test";
import {
  createEventBus,
  type CustomEntry,
  DefaultResourceLoader,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import chocoPiHooks from "../src/extension.ts";
import { createHostFixtures } from "./host-fixtures.ts";
import { HookEngine, mergeResults } from "../src/engine.ts";
import type { HookInput, JsonObject } from "../src/types.ts";

const SUBAGENTS_MANAGER_KEY = Symbol.for("pi-subagents:manager");

async function activate(name: string) {
  const cwd = process.cwd();
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    eventBus: createEventBus(),
    extensionFactories: [{ name, factory: chocoPiHooks }],
    noExtensions: true,
    disabledBuiltinExtensions: ["mcp", "codemode", "tool-search"],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await loader.reload();
  const loaded = loader.getExtensions();
  assert.deepEqual(loaded.errors, []);
  const extension = loaded.extensions.find((entry) => entry.path === `<inline:${name}>`);
  assert.ok(extension);
  return {
    emit: async (event: string, payload: JsonObject, ctx: ExtensionContext) => {
      for (const handler of extension.handlers.get(event) ?? []) await handler(payload, ctx);
    },
    dispose: () => {
      loaded.runtime.invalidate();
    },
  };
}

const host = createHostFixtures();

function sessionContext(sessionId: string, parentSessionId?: string): ExtensionContext {
  const entries: CustomEntry[] = parentSessionId
    ? [
        {
          type: "custom",
          id: "marker",
          parentId: null,
          timestamp: "",
          customType: "choco-pi:subagent",
          data: { parentSessionId, agentId: `agent-${sessionId}`, agentType: "Explore" },
        },
      ]
    : [];
  return host.makeContext({
    cwd: process.cwd(),
    mode: "json",
    thinkingLevel: "off",
    hasUI: false,
    sessionManager: host.makeSessionManager({
      getSessionId: () => sessionId,
      getSessionFile: () => undefined,
      getSessionName: () => undefined,
      getEntries: () => entries,
    }),
  });
}

test("subagent hooks fire in the top-level session and skip session-level events", async (t) => {
  const inputs: HookInput[] = [];
  t.mock.method(HookEngine.prototype, "run", (input: HookInput) => {
    inputs.push(input);
    return Promise.resolve(mergeResults(input.hook_event_name, []));
  });
  const children = new Set<string>();
  Object.defineProperty(globalThis, SUBAGENTS_MANAGER_KEY, {
    configurable: true,
    value: { isChildSessionId: (id: string) => children.has(id) },
  });
  t.after(() => Reflect.deleteProperty(globalThis, SUBAGENTS_MANAGER_KEY));

  const sessions = [
    ["root", undefined],
    ["child", "root"],
    ["grandchild", "child"],
    ["resumed", "root"],
  ] as const;
  children.add("child");
  children.add("grandchild");
  const hooks = await Promise.all(sessions.map(([id]) => activate(id)));
  try {
    for (const [index, [id, parent]] of sessions.entries())
      await hooks[index]?.emit("session_start", { reason: "startup" }, sessionContext(id, parent));
    for (const [index, [id, parent]] of sessions.entries()) {
      const ctx = sessionContext(id, parent);
      await hooks[index]?.emit("input", { source: "interactive", text: "task", images: [] }, ctx);
      await hooks[index]?.emit(
        "before_agent_start",
        { messageType: "user", prompt: "task", systemPromptOptions: {} },
        ctx,
      );
      await hooks[index]?.emit(
        "tool_call",
        { toolName: "read", toolCallId: `call-${id}`, input: { path: "x" } },
        ctx,
      );
    }
    children.clear();
    for (const [index, [id, parent]] of sessions.entries())
      await hooks[index]?.emit("session_shutdown", { reason: "quit" }, sessionContext(id, parent));
  } finally {
    for (const hook of hooks) hook.dispose();
  }

  const fired = (event: string) =>
    inputs
      .filter((input) => input.hook_event_name === event)
      .map((input) => [
        input.session_id,
        input.agent_id ?? null,
        input.agent_type ?? null,
        input.root_session_id ?? null,
      ]);
  assert.deepEqual(fired("SessionStart"), [
    ["root", null, null, null],
    ["resumed", null, null, null],
  ]);
  assert.deepEqual(
    fired("UserPromptSubmit").map(([id]) => id),
    ["root", "resumed"],
  );
  assert.deepEqual(
    fired("SessionEnd").map(([id]) => id),
    ["root", "resumed"],
  );
  assert.deepEqual(fired("SubagentStart"), [
    ["root", "agent-child", "Explore", "root"],
    ["root", "agent-grandchild", "Explore", "root"],
  ]);
  assert.deepEqual(fired("PreToolUse"), [
    ["root", null, null, null],
    ["root", "agent-child", "Explore", "root"],
    ["root", "agent-grandchild", "Explore", "root"],
    ["resumed", null, null, null],
  ]);
});
