import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { InteractiveMode } from "@earendil-works/pi-coding-agent";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import statusCommands from "../profile/extensions/status-commands.ts";
import {
  computeCacheWaste,
  formatSessionInfo,
  formatTokens,
  subagentTranscriptDirs,
  summarizeMainUsage,
  summarizeSessionSubagents,
  summarizeSubagentUsage,
  totalTokens,
  type CacheWaste,
  type MainUsage,
  type SubagentUsage,
} from "../profile/extensions/lib/session-usage.ts";
import { isFunction, type RuntimeValue } from "../profile/extensions/lib/runtime-values.ts";
import { loadFixtureExtension } from "./helpers/host-fixtures.ts";
import { ownPropertyValue } from "./helpers/runtime-load.ts";
import { makeAssistantMessage, makeMessageEntry, makeUserMessage } from "./test-fixtures.ts";

type UsageInput = {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  costInput?: number;
  costCacheRead?: number;
  costCacheWrite?: number;
  costTotal?: number;
};

function usage(values: UsageInput) {
  const input = values.input ?? 0;
  const output = values.output ?? 0;
  const cacheRead = values.cacheRead ?? 0;
  const cacheWrite = values.cacheWrite ?? 0;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: input + output + cacheRead + cacheWrite,
    cost: {
      input: values.costInput ?? 0,
      output: 0,
      cacheRead: values.costCacheRead ?? 0,
      cacheWrite: values.costCacheWrite ?? 0,
      total: values.costTotal ?? 0,
    },
  };
}

type UsageEntry = Extract<SessionEntry, { type: "usage" }>;

let nextEntryId = 0;
const ENTRY_TIMESTAMP = "2026-01-01T00:00:00.000Z";

function nextId(): string {
  nextEntryId += 1;
  return `e${nextEntryId}`;
}

function messageEntry(message: AgentMessage): SessionEntry {
  return makeMessageEntry(message, { id: nextId(), timestamp: ENTRY_TIMESTAMP });
}

function assistantEntry(
  provider: string,
  model: string,
  values: UsageInput,
  extra: { responseModel?: string; toolCalls?: number } = {},
): SessionEntry {
  const toolCalls = Array.from({ length: extra.toolCalls ?? 0 }, (_unused, index) => ({
    type: "toolCall" as const,
    id: `call-${index}`,
    name: "tool",
    arguments: {},
  }));
  const id = nextId();
  const message = makeAssistantMessage({
    provider,
    model,
    responseModel: extra.responseModel,
    content: toolCalls,
    usage: usage(values),
    timestamp: nextEntryId,
  });
  return makeMessageEntry(message, { id, timestamp: ENTRY_TIMESTAMP });
}

function userEntry(): SessionEntry {
  return messageEntry(makeUserMessage({ content: [] }));
}

function toolResultEntry(values?: UsageInput): SessionEntry {
  const message: ToolResultMessage = {
    role: "toolResult",
    toolCallId: "call-0",
    toolName: "tool",
    content: [],
    isError: false,
    timestamp: 0,
  };
  if (values) message.usage = usage(values);
  return messageEntry(message);
}

function usageEntry(
  fields: Omit<UsageEntry, "type" | "id" | "parentId" | "timestamp">,
): SessionEntry {
  return { type: "usage", id: nextId(), parentId: null, timestamp: ENTRY_TIMESTAMP, ...fields };
}

function resetEntry(type: "compaction" | "branch_summary", values?: UsageInput): SessionEntry {
  const base = { id: nextId(), parentId: null, timestamp: ENTRY_TIMESTAMP, summary: "" };
  const summaryUsage = values ? usage(values) : undefined;
  if (type === "branch_summary") return { ...base, type, fromId: "e0", usage: summaryUsage };
  return { ...base, type, firstKeptEntryId: "e0", tokensBefore: 0, usage: summaryUsage };
}

function warmingEntry(values: UsageInput): SessionEntry {
  return usageEntry({
    kind: "cache_warm",
    provider: "anthropic",
    model: "claude-fable-5",
    usage: usage(values),
  });
}

test("formatTokens matches Pi's compact scale at every boundary", () => {
  assert.equal(formatTokens(0), "0");
  assert.equal(formatTokens(999), "999");
  assert.equal(formatTokens(1000), "1.0k");
  assert.equal(formatTokens(9999), "10.0k");
  assert.equal(formatTokens(10_000), "10k");
  assert.equal(formatTokens(177_237), "177k");
  assert.equal(formatTokens(1_000_000), "1.0M");
  assert.equal(formatTokens(10_000_000), "10M");
  assert.equal(formatTokens(75_145_837), "75M");
});

test("summarizeMainUsage counts messages and attributes cost per response model", () => {
  const entries: SessionEntry[] = [
    userEntry(),
    assistantEntry(
      "anthropic",
      "claude-fable-5",
      { input: 100, output: 20, costTotal: 1.5 },
      {
        toolCalls: 2,
      },
    ),
    toolResultEntry({ input: 7, costTotal: 0.25 }),
    toolResultEntry(),
    assistantEntry(
      "openrouter",
      "auto",
      { input: 50, output: 10, costTotal: 0.75 },
      {
        responseModel: "gpt-5.6-sol",
      },
    ),
    resetEntry("compaction", { input: 3, costTotal: 0.1 }),
  ];

  const summary = summarizeMainUsage(entries);
  assert.deepEqual(summary.counts, {
    total: 5,
    user: 1,
    assistant: 2,
    toolCalls: 2,
    toolResults: 2,
  });
  assert.equal(summary.totals.cost.toFixed(2), "2.60");
  assert.deepEqual(
    summary.breakdown.map((entry) => entry.key),
    ["anthropic/claude-fable-5", "openrouter/gpt-5.6-sol", "Tools/summaries"],
  );
  const other = summary.breakdown.find((entry) => entry.key === "Tools/summaries");
  assert.equal(other?.tokens, 10, "tool and compaction usage share one bucket");
});

test("summarizeMainUsage keeps cache warming outside conversation totals", () => {
  const summary = summarizeMainUsage([
    assistantEntry("anthropic", "claude-fable-5", { input: 100, costTotal: 1.25 }),
    warmingEntry({ cacheRead: 100, output: 1, costTotal: 0.004 }),
    warmingEntry({ cacheRead: 120, output: 1, costTotal: 0.006 }),
  ]);

  assert.equal(summary.totals.cost, 1.25);
  assert.equal(summary.warming.count, 2);
  assert.equal(summary.warming.cost, 0.01);
  assert.equal(summary.warming.usage.cacheRead, 220);
  assert.equal(totalTokens(summary.warming.usage), 222);
});

test("summarizeMainUsage counts appended usage but leaves subagent usage to the sub section", () => {
  const summary = summarizeMainUsage([
    assistantEntry("anthropic", "claude-fable-5", { input: 100, costTotal: 1.25 }),
    usageEntry({
      kind: "subagent",
      provider: "openai",
      model: "gpt-5.6-sol",
      note: "reviewer",
      usage: usage({ input: 500, costTotal: 3 }),
    }),
    usageEntry({
      kind: "image_generation",
      provider: "google",
      model: "imagen",
      usage: usage({ output: 40, costTotal: 0.5 }),
    }),
  ]);

  assert.equal(summary.totals.cost, 1.75);
  assert.equal(summary.totals.input, 100);
  assert.equal(summary.totals.output, 40);
  assert.deepEqual(
    summary.breakdown.map((entry) => entry.key),
    ["anthropic/claude-fable-5", "google/imagen"],
  );
  assert.equal(summary.warming.count, 0);
});

test("computeCacheWaste bills material full and partial cache collapse", () => {
  const prices = { find: () => ({ cost: { cacheRead: 0.3 } }) };
  const entries: SessionEntry[] = [
    assistantEntry("anthropic", "claude-fable-5", { cacheWrite: 150_000 }),
    assistantEntry("anthropic", "claude-fable-5", {
      input: 60_000,
      costInput: 0.18,
      cacheRead: 90_000,
      costCacheRead: 0.027,
    }),
    assistantEntry("anthropic", "claude-fable-5", {
      input: 150_000,
      costInput: 0.45,
      cacheRead: 0,
    }),
  ];

  const waste = computeCacheWaste(entries, prices);
  assert.equal(waste.missCount, 2);
  assert.equal(waste.missedTokens, 210_000);
  assert.equal(waste.missedCost.toFixed(3), "0.567");
});

test("computeCacheWaste ignores absolute and proportional breakpoint noise", () => {
  const prices = { find: () => ({ cost: { cacheRead: 0.3 } }) };
  const previous = assistantEntry("anthropic", "claude-fable-5", { cacheWrite: 147_224 });
  const stablePrefix = computeCacheWaste(
    [
      previous,
      assistantEntry("anthropic", "claude-fable-5", {
        input: 4_403,
        cacheRead: 146_176,
      }),
    ],
    prices,
  );
  assert.deepEqual(stablePrefix, { missedTokens: 0, missedCost: 0, missCount: 0 });

  const noisy = computeCacheWaste(
    [
      assistantEntry("anthropic", "claude-fable-5", { cacheWrite: 20_000 }),
      assistantEntry("anthropic", "claude-fable-5", { cacheRead: 19_500, input: 500 }),
    ],
    prices,
  );
  assert.deepEqual(noisy, { missedTokens: 0, missedCost: 0, missCount: 0 });
});

test("computeCacheWaste does not count a cold-start prompt", () => {
  const waste = computeCacheWaste(
    [assistantEntry("anthropic", "claude-fable-5", { input: 150_000, costInput: 0.45 })],
    { find: () => ({ cost: { cacheRead: 0.3 } }) },
  );
  assert.deepEqual(waste, { missedTokens: 0, missedCost: 0, missCount: 0 });
});

test("computeCacheWaste restarts after compaction and branch summaries", () => {
  for (const resetType of ["compaction", "branch_summary"] as const) {
    const entries: SessionEntry[] = [
      assistantEntry("anthropic", "claude-fable-5", { cacheWrite: 150_000 }),
      resetEntry(resetType),
      assistantEntry("anthropic", "claude-fable-5", { input: 150_000, costInput: 0.45 }),
    ];
    const waste = computeCacheWaste(entries, { find: () => undefined });
    assert.equal(waste.missCount, 0, `post-${resetType} prompt is new content`);
  }
});

test("computeCacheWaste charges a material miss across a model switch", () => {
  const waste = computeCacheWaste(
    [
      assistantEntry("anthropic", "claude-fable-5", { cacheWrite: 100_000 }),
      assistantEntry("openai-codex", "gpt-5.6-sol", { input: 100_000, costInput: 0.2 }),
    ],
    { find: () => ({ cost: { cacheRead: 0.5 } }) },
  );
  assert.equal(waste.missCount, 1);
  assert.equal(waste.missedTokens, 100_000);
  assert.equal(waste.missedCost.toFixed(3), "0.150");
});

test("summarizeSubagentUsage totals every agent transcript under one root session", async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "choco-pi-subagent-usage-"));
  const originalTmp = process.env.TMPDIR;
  process.env.TMPDIR = root;
  context.after(async () => {
    if (originalTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = originalTmp;
    await rm(root, { recursive: true, force: true });
  });

  const sessionId = "01a02297-90eb-765c-a0e4-bb28e8162b40";
  const base = path.join(root, `choco-pi-subagents-${process.getuid?.() ?? 0}`);
  const orchestrator = path.join(base, "Users-me-project", sessionId, "tasks");
  const nested = path.join(base, "Users-me-project-wt-1", sessionId, "tasks");
  const otherSession = path.join(base, "Users-me-project", "another-session", "tasks");
  await mkdir(orchestrator, { recursive: true });
  await mkdir(nested, { recursive: true });
  await mkdir(otherSession, { recursive: true });

  const line = (message: RuntimeValue): string => JSON.stringify({ isSidechain: true, message });
  await writeFile(
    path.join(orchestrator, "aaaa.output"),
    [
      line({ role: "user", content: "go" }),
      line({
        role: "assistant",
        provider: "openai-codex",
        model: "gpt-5.6-sol",
        usage: usage({ input: 100, output: 50, cacheRead: 900, costTotal: 2 }),
      }),
      line({ role: "toolResult", content: "…" }),
      "",
    ].join("\n"),
  );
  await writeFile(
    path.join(nested, "bbbb.output"),
    `${line({
      role: "assistant",
      provider: "anthropic",
      model: "claude-fable-5",
      usage: usage({ input: 10, output: 5, costTotal: 0.5 }),
    })}\n`,
  );
  await writeFile(
    path.join(otherSession, "cccc.output"),
    `${line({
      role: "assistant",
      provider: "anthropic",
      model: "claude-fable-5",
      usage: usage({ input: 999, costTotal: 99 }),
    })}\n`,
  );

  assert.equal(subagentTranscriptDirs(sessionId).length, 2);
  const summary = summarizeSubagentUsage(sessionId);
  assert.equal(summary.agents, 2, "a transcript with no usage must not count as an agent");
  assert.equal(summary.totals.cost, 2.5);
  assert.equal(totalTokens(summary.totals), 1065);
  assert.deepEqual(
    summary.breakdown.map((entry) => entry.key),
    ["openai-codex/gpt-5.6-sol", "anthropic/claude-fable-5"],
  );

  assert.deepEqual(subagentTranscriptDirs("../escape"), [], "a session id is never a path");
});

test("recorded subagent usage entries replace transcripts without double counting", async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "choco-pi-subagent-entries-"));
  const originalTmp = process.env.TMPDIR;
  process.env.TMPDIR = root;
  context.after(async () => {
    if (originalTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = originalTmp;
    await rm(root, { recursive: true, force: true });
  });

  const sessionId = "01a02297-entries";
  const tasks = path.join(
    root,
    `choco-pi-subagents-${process.getuid?.() ?? 0}`,
    "cwd",
    sessionId,
    "tasks",
  );
  await mkdir(tasks, { recursive: true });
  await writeFile(
    path.join(tasks, "aaaa.output"),
    `${JSON.stringify({
      message: {
        role: "assistant",
        provider: "openai",
        model: "gpt-5.6-sol",
        usage: usage({ input: 100, costTotal: 1 }),
      },
    })}\n`,
  );
  const report = (note: string, model: string, costTotal: number) =>
    usageEntry({
      kind: "subagent",
      provider: "openai",
      model,
      note,
      usage: usage({ input: 100, costTotal }),
    });
  const main = assistantEntry("anthropic", "claude-fable-5", { input: 10, costTotal: 0.5 });
  const entries = [
    main,
    report("explorer", "gpt-5.6-sol", 1),
    report("explorer", "gpt-5.6-sol", 0.25),
    report("reviewer", "gpt-5.6-astra", 2),
  ];

  assert.equal(summarizeSessionSubagents([main], sessionId).source, "transcripts");
  const sub = summarizeSessionSubagents(entries, sessionId);
  assert.equal(sub.source, "entries");
  assert.equal(sub.agents, 2, "a resumed agent reporting twice is still one agent");
  assert.equal(sub.totals.cost, 3.25, "the transcript of an already reported run is ignored");
  assert.deepEqual(
    sub.breakdown.map((entry) => [entry.key, entry.cost]),
    [
      ["openai/gpt-5.6-astra", 2],
      ["openai/gpt-5.6-sol", 1.25],
    ],
  );

  const body = formatSessionInfo({
    sessionName: undefined,
    sessionFile: undefined,
    sessionId,
    main: summarizeMainUsage(entries),
    cacheWaste: NO_WASTE,
    subagents: sub,
    subagentsRunning: true,
    cacheWarming: CACHE_WARMING,
  });
  assert.match(body, /^Cost {8}\$3\.75 total$/m, "main and sub-agent cost are each counted once");
  assert.match(body, /^  sub \(2 agents; run reports\) {2}\$3\.25 · /m);
  assert.doesNotMatch(body, /transcript/);
  assert.match(body, /running agent's cost is counted once its run ends/);
});

const NO_SUBAGENTS: SubagentUsage = {
  source: "transcripts",
  agents: 0,
  totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
  breakdown: [],
  directories: [],
};

const NO_WASTE: CacheWaste = { missedTokens: 0, missedCost: 0, missCount: 0 };

const MAIN: MainUsage = {
  counts: { total: 504, user: 30, assistant: 243, toolCalls: 231, toolResults: 231 },
  totals: {
    input: 172_327,
    output: 495_445,
    cacheRead: 65_882_725,
    cacheWrite: 6_686_525,
    cost: 226.109,
  },
  breakdown: [
    { key: "anthropic/claude-fable-5", cost: 224.121, tokens: 73_059_785 },
    { key: "Tools/summaries", cost: 1.988, tokens: 177_237 },
  ],
  warming: {
    count: 2,
    usage: { input: 0, output: 2, cacheRead: 220, cacheWrite: 0, cost: 0.01 },
    cost: 0.01,
  },
};

const CACHE_WARMING = { summary: "off" };

test("formatSessionInfo renders a concise, unstyled session summary", () => {
  const sessionFile = path.join(homedir(), ".pi", "agent", "sessions", "main.jsonl");
  const body = formatSessionInfo({
    sessionName: undefined,
    sessionFile,
    cwd: "/workspace/project",
    sessionId: "01a02297",
    main: MAIN,
    cacheWaste: { missedTokens: 5_662_340, missedCost: 107.584, missCount: 37 },
    subagents: NO_SUBAGENTS,
    subagentsRunning: false,
    cacheWarming: CACHE_WARMING,
  });

  assert.equal(body.split("\n")[0], "Session Info");
  assert.match(body, /^File {8}~\/\.pi\/agent\/sessions\/main\.jsonl \(missing\)$/m);
  assert.ok(!body.includes(sessionFile), "the full absolute session path is not shown");
  assert.match(body, /^Messages {4}504 total · 30 user · 243 assistant · 231 tool calls$/m);
  assert.match(body, /^Tokens {6}72\.7M in · 90\.6% cached · 495\.4k out$/m);
  assert.match(body, /^Cache warming {2}off$/m);
  assert.match(body, /^Warming usage {2}2 refreshes, \$0\.010$/m);
  assert.match(body, /^Cost {8}\$226\.11 total \(excl\. warming\)$/m);
  assert.match(body, /^  main {2}claude-fable-5 {2}\$224\.12 · 73\.1M tok$/m);
  assert.match(body, /^  cache re-billed {2}\$107\.58 · 5\.7M tok · 37 misses$/m);
  assert.ok(!body.includes("\u001b"), "plain output contains no ANSI escapes");
});

test("formatSessionInfo separates the main agent from its sub-agents in the total", () => {
  const body = formatSessionInfo({
    sessionName: "novaid",
    sessionFile: undefined,
    sessionId: "01a02297",
    main: MAIN,
    cacheWaste: NO_WASTE,
    subagents: {
      source: "transcripts",
      agents: 35,
      totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 212_000_000, cost: 198.965 },
      breakdown: [
        { key: "openai-codex/gpt-5.6-sol", cost: 127.669, tokens: 178_000_000 },
        { key: "anthropic/claude-fable-5", cost: 68.094, tokens: 30_000_000 },
      ],
      directories: ["/tmp/tasks"],
    },
    subagentsRunning: true,
    cacheWarming: CACHE_WARMING,
  });

  assert.match(body, /^Name {8}novaid$/m);
  assert.match(body, /^File {8}In-memory$/m);
  assert.match(
    body,
    /^Cost {8}\$425\.07 total \(excl\. warming\)$/m,
    "the total must include every sub-agent but exclude warming",
  );
  assert.match(body, /^  main {2}claude-fable-5 {2}\$224\.12 · 73\.1M tok$/m);
  assert.match(body, /^  sub \(35 agents; transcripts\) {2}\$198\.97 · 212\.0M tok$/m);
  assert.match(body, /^ {6}gpt-5\.6-sol {2}\$127\.67 · 178\.0M tok$/m);
  assert.match(body, /transcripts, not from a live meter/);
  assert.match(body, /current turn is counted only once that turn ends/);
});

test("formatSessionInfo assigns semantic roles to money and cache-hit thresholds", () => {
  const colors: string[] = [];
  const style = {
    fg: (color: string, text: string) => {
      colors.push(`${color}:${text}`);
      return text;
    },
    bold: (text: string) => text,
  };
  const render = (cacheRead: number, input: number) => {
    colors.length = 0;
    formatSessionInfo(
      {
        sessionName: undefined,
        sessionFile: undefined,
        sessionId: "01a02297",
        main: { ...MAIN, totals: { ...MAIN.totals, cacheRead, cacheWrite: 0, input } },
        cacheWaste: NO_WASTE,
        subagents: NO_SUBAGENTS,
        subagentsRunning: false,
        cacheWarming: CACHE_WARMING,
      },
      style,
    );
    return [...colors];
  };

  const good = render(900, 100);
  assert.ok(good.includes("success:90.0%"));
  assert.ok(good.includes("warning:$226.11"));
  assert.ok(good.includes("accent:Session Info"));
  assert.ok(good.includes("accent:claude-fable-5"));
  assert.ok(render(500, 500).includes("warning:50.0%"));
  assert.ok(render(100, 900).includes("error:10.0%"));
});

test("Pi still exposes the /session handler this extension retires", () => {
  assert.ok(
    isFunction(
      Object.getOwnPropertyDescriptor(InteractiveMode.prototype, "handleSessionCommand")?.value,
    ),
    "interactive mode must keep handleSessionCommand for the /session redirect to apply",
  );
});

type HostMethod = (this: RuntimeValue) => void;

function isHostMethod(value: RuntimeValue): value is HostMethod {
  return isFunction(value);
}

test("the extension points Pi's built-in /session at /status", async (t) => {
  const prototype = InteractiveMode.prototype;
  const original = ownPropertyValue(prototype, "handleSessionCommand");
  const originalIsExtensionCommand = ownPropertyValue(prototype, "isExtensionCommand");
  t.after(() => {
    Reflect.set(prototype, "handleSessionCommand", original);
    Reflect.set(prototype, "isExtensionCommand", originalIsExtensionCommand);
    Reflect.set(prototype, "__chocoPiSessionCommandApplied", undefined);
  });

  const extension = await loadFixtureExtension(statusCommands, {
    getThinkingLevel: () => "medium",
  });
  const commands = extension.extension.commands;

  assert.ok(commands.has("status"), "/status must stay registered");
  assert.ok(!commands.has("session"), "a built-in name cannot be taken by an extension command");
  const patched = ownPropertyValue(prototype, "handleSessionCommand");
  assert.notEqual(patched, original);
  assert.ok(isHostMethod(patched));

  const prompts: string[] = [];
  patched.call({
    session: {
      cacheWarmingStatus: undefined,
      prompt: (text: string) => {
        prompts.push(text);
        return Promise.resolve();
      },
    },
    settingsManager: { getCacheWarmingMode: () => "off" },
  });
  assert.deepEqual(prompts, ["/status"]);
});

test("the status provider row names a ChatGPT sign-in on the stock openai endpoint", async () => {
  const { providerDisplay } = await import("../profile/extensions/session-status.ts");
  const stock = { baseUrl: "https://api.openai.com/v1" };
  assert.equal(providerDisplay("openai", stock, true), "openai (ChatGPT sign-in)");
  assert.equal(providerDisplay("openai", { baseUrl: "https://api.openai.com/v1/" }), "openai");
  assert.equal(providerDisplay("openai", stock, false), "openai");
  assert.equal(providerDisplay("openai", stock, undefined), "openai");
  assert.equal(
    providerDisplay("openai-codex", { baseUrl: "https://chatgpt.com/backend-api/codex" }, true),
    "openai-codex (ChatGPT sign-in, legacy)",
  );
  assert.equal(
    providerDisplay("openai", { baseUrl: "https://proxy.example/v1" }, true),
    "openai (ChatGPT sign-in) - https://proxy.example/v1",
  );
  assert.doesNotMatch(providerDisplay("openai", stock, true), /api key/i);
});
