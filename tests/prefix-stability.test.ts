import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { arr, compile, num, obj, str } from "@earendil-works/pi-schema";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import toolSearch, { ALWAYS_ACTIVE_TOOL_NAMES } from "../profile/extensions/tool-search.ts";
import type { RuntimeValue } from "../profile/extensions/lib/runtime-values.ts";
import {
  loadFixtureExtension,
  makeExtensionContext,
  makeReadonlySessionManager,
} from "./helpers/host-fixtures.ts";
import { makeToolInfo } from "./test-fixtures.ts";

const PrefixBudgetCaptureSchema = obj(
  {
    model: str(),
    before: obj({ total: num(), system: num(), tools: num() }, { open: true }),
    after: obj({ total: num(), system: num(), tools: num() }, { open: true }),
    codeModeTools: num(),
    rewrites: num(),
    toolNames: arr(str()),
  },
  { open: true },
);

const isPrefixBudgetCapture = compile(PrefixBudgetCaptureSchema).check;

async function readCapture(path: string) {
  const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
  if (!isPrefixBudgetCapture(parsed)) throw new Error("Invalid U2 prefix capture");
  return parsed;
}

test("live Opus native surface matches the capture and stays within its budget", async () => {
  const capture = await readCapture(
    fileURLToPath(new URL("./fixtures/u2-prefix-capture.json", import.meta.url)),
  );
  const codeModeOwnedDirectTools = new Set([
    "read",
    "bash",
    "edit",
    "write",
    "apply_patch",
    "exec_command",
    "write_stdin",
    "view_image",
    "image_gen__imagegen",
  ]);
  const liveToolNames = ALWAYS_ACTIVE_TOOL_NAMES.filter(
    (toolName) => !codeModeOwnedDirectTools.has(toolName),
  );
  const toolSearchIndex = liveToolNames.indexOf("tool_search");
  if (toolSearchIndex >= 0) {
    liveToolNames.splice(toolSearchIndex, 1);
    liveToolNames.push("tool_search");
  }

  assert.ok(liveToolNames.length <= 20);
  assert.deepEqual(liveToolNames, capture.toolNames);
  assert.equal(capture.rewrites, 0);
});

test("never changes active tools after the first before_agent_start", async () => {
  let activeTools = ["read", "exec_command"];
  const registeredToolNames: string[] = [];
  const eventHandlers = new Map<string, (payload: RuntimeValue) => void>();
  const commits: string[][] = [];
  const events = createEventBus();

  const extension = await loadFixtureExtension(toolSearch, {
    registerTool: (tool) => {
      registeredToolNames.push(tool.name);
    },
    getAllTools: () =>
      [...activeTools, "synthetic_web_search", ...registeredToolNames].map((name) =>
        makeToolInfo(name),
      ),
    getActiveTools: () => activeTools,
    setActiveTools: (names) => {
      commits.push([...names]);
      activeTools = [...names];
    },
    events: {
      on: (name, handler) => {
        eventHandlers.set(name, handler);
        return events.on(name, handler);
      },
      emit: events.emit.bind(events),
    },
  });
  const freshSession = makeExtensionContext({
    sessionManager: makeReadonlySessionManager({ getBranch: () => [] }),
  });
  const emitLifecycle = (type: string) => {
    for (const handler of extension.handlers(type)) void handler({ type }, freshSession);
  };

  emitLifecycle("session_start");
  emitLifecycle("before_agent_start");
  const commitsAfterFirstRequest = commits.length;

  activeTools = [...activeTools, "synthetic_web_search"];
  eventHandlers.get("pi-mcp-adapter/status/v1")?.({ servers: [] });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(
    commits.length,
    commitsAfterFirstRequest,
    "setActiveTools must not be called after the first before_agent_start",
  );
});
