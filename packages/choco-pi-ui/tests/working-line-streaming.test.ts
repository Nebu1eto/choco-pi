import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { initTheme } from "@earendil-works/pi-coding-agent";
import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import { loadZentuiModule, SKIP_WITHOUT_ZENTUI } from "../../../tests/zentui-build.ts";
import { exportsFunctions, type ZentuiModuleRecord } from "./zentui-exports.ts";

type Indicator = { frames?: string[]; intervalMs?: number };
type Host = ReturnType<typeof createHost>;
type Handler = (event: RuntimeValue, ctx: Host["ctx"]) => Promise<void> | void;
type FakePi = { on: (name: string, handler: Handler) => void };
type ActivationModule = ZentuiModuleRecord & { default: (pi: FakePi) => Promise<void> };

initTheme("dark", false);

const plain = (text: string) => text;
const theme = {
  fg: (_role: string, text: string) => text,
  bg: (_role: string, text: string) => text,
  bold: plain,
  italic: plain,
  underline: plain,
  strikethrough: plain,
  inverse: plain,
};

function createHost(cwd: string) {
  const indicators: string[][] = [];
  const ui = {
    theme,
    getEditorComponent: () => undefined,
    getEditorText: () => "",
    setEditorText: () => {},
    setEditorComponent: () => {},
    setFooter: () => {},
    notify: () => {},
    setWorkingMessage: () => {},
    setWorkingIndicator: (options?: Indicator) => {
      indicators.push(options?.frames ?? []);
    },
  };
  const ctx = {
    cwd,
    hasUI: true,
    mode: "tui",
    ui,
    model: { contextWindow: 200_000 },
    getContextUsage: () => undefined,
    sessionManager: {
      getSessionName: () => "Session",
      getEntries: () => [],
      buildContextEntries: () => [],
    },
    isIdle: () => true,
  };
  return { ctx, indicators };
}

function assistantMessage(output: number) {
  return {
    role: "assistant",
    content: [{ type: "text", text: "streamed" }],
    usage: { input: 10, output, cacheRead: 0, cacheWrite: 0, totalTokens: 10 + output },
    stopReason: "stop",
  };
}

function isActivationModule(module: ZentuiModuleRecord): module is ActivationModule {
  return exportsFunctions(module, ["default"]);
}

async function startWorkingLine(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "working-line-streaming-"));
  const agentDir = path.join(root, "agent");
  await mkdir(agentDir);
  await writeFile(
    path.join(agentDir, "settings.json"),
    JSON.stringify({ chocoPi: { ui: { components: { workingLine: { enabled: true } } } } }),
  );
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const module = await loadZentuiModule("index.js");
  assert.ok(isActivationModule(module));
  const handlers = new Map<string, Handler[]>();
  await module.default({
    on: (name, handler) => {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
  });
  const host = createHost(root);
  const emit = async (name: string, event: RuntimeValue = {}) => {
    for (const handler of handlers.get(name) ?? []) await handler(event, host.ctx);
  };
  await emit("session_start", { reason: "startup" });
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
  t.after(async () => {
    await emit("session_shutdown");
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(root, { recursive: true, force: true });
  });
  await emit("agent_start");
  await emit("turn_start");
  const stream = async (from: number, to: number) => {
    for (let output = from; output <= to; output += 1) {
      await emit("message_update", { message: assistantMessage(output) });
    }
  };
  const shown = () => stripVTControlCharacters(host.indicators.at(-1)?.[0] ?? "");
  return { emit, stream, shown, indicators: host.indicators };
}

test(
  "streamed tokens reuse the working-line animation until the next clock tick",
  { skip: SKIP_WITHOUT_ZENTUI },
  async (t) => {
    const { emit, stream, shown, indicators } = await startWorkingLine(t);
    await stream(1, 1);
    assert.match(shown(), /↑10 ↓1$/);
    const installed = indicators.length;

    await stream(2, 200);
    assert.equal(indicators.length, installed, "no rebuild between clock ticks");

    t.mock.timers.tick(1000);
    assert.equal(indicators.length, installed + 1, "one rebuild per clock tick");
    assert.match(shown(), /↑10 ↓200$/);

    await stream(201, 240);
    await emit("message_end", { message: assistantMessage(245) });
    assert.equal(indicators.length, installed + 2);
    assert.match(shown(), /↑10 ↓245$/, "the final usage is shown at once");
  },
);
