import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  agentLabels,
  condenseStatusRows,
  contextWindowLabel,
  describePath,
  formatStatus,
  formatCacheWarming,
  lookupModelRecord,
  normalizePackageKey,
  parseAgentFrontmatter,
  summarizeStatusRows,
  summarizeMcpServers,
} from "../profile/extensions/session-status.ts";
import { recordNativeContextWindow } from "../profile/extensions/lib/context-policy.ts";
import {
  makeExtensionCommandContext,
  makeReadonlySessionManager,
} from "./helpers/host-fixtures.ts";

test("MCP status counts merged config and registrations without adapter cache", async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), "choco-pi-status-mcp-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = directory;
  context.after(async () => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(directory, { recursive: true, force: true });
  });
  await mkdir(path.join(directory, ".pi"));
  assert.equal(await summarizeMcpServers(directory), "none configured");
  await writeFile(
    path.join(directory, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        shared: {},
        enabled: {},
        disabled: { disabled: true },
        builtinDisabled: { enabled: false },
      },
    }),
  );
  await writeFile(
    path.join(directory, ".pi", "mcp.json"),
    JSON.stringify({
      mcpServers: { shared: { enabled: false }, project: {} },
    }),
  );
  assert.equal(
    await summarizeMcpServers(directory, ["enabled", "registered", "disabled", "builtinDisabled"]),
    "3 configured (see /mcp)",
  );
  await writeFile(path.join(directory, "mcp-cache.json"), JSON.stringify({ servers: {} }));
  assert.equal(await summarizeMcpServers(directory), "2 configured (see /mcp)");
  await writeFile(path.join(directory, ".pi", "mcp.json"), "not JSON");
  assert.equal(await summarizeMcpServers(directory), "2 configured (see /mcp)");
  await writeFile(path.join(directory, "mcp.json"), JSON.stringify({ mcpServers: [] }));
  assert.equal(await summarizeMcpServers(directory), "none configured");
  await writeFile(
    path.join(directory, "mcp.json"),
    `\uFEFF${JSON.stringify({ mcpServers: { bom: {} } })}`,
  );
  assert.equal(await summarizeMcpServers(directory), "1 configured (see /mcp)");
});

test("formatCacheWarming renders actual state before decision explanations", () => {
  assert.equal(formatCacheWarming({ mode: "off", status: undefined }), "off");
  assert.equal(
    formatCacheWarming(
      {
        mode: "idle",
        status: {
          state: "scheduled",
          nextWarmAt: 65_000,
          decision: {
            phase: "idle",
            warmCost: 0.004,
            missCost: 0.2,
            continuationProbability: 0.75,
            expectedSavings: 0.146,
            economicsAvailable: true,
            action: "warm",
          },
        },
      },
      5_000,
    ),
    "idle · Decision in 1m (75% continuation, expected savings $0.146 -> warm)",
  );
  assert.equal(
    formatCacheWarming(
      {
        mode: "streaming",
        status: {
          state: "scheduled",
          nextWarmAt: 3_200_000,
          decision: {
            phase: "streaming",
            warmCost: 0.003,
            missCost: 0.029,
            continuationProbability: 1,
            expectedSavings: 0.029,
            economicsAvailable: true,
            action: "stop",
          },
        },
      },
      5_000,
    ),
    "streaming · Decision in 53m 15s (100% continuation, expected savings $0.029 -> stop)",
  );
  assert.equal(
    formatCacheWarming({
      mode: "idle",
      status: {
        state: "refreshing",
        decision: {
          phase: "idle",
          warmCost: 0.003,
          missCost: 0.029,
          continuationProbability: 0,
          expectedSavings: -0.003,
          economicsAvailable: true,
          action: "stop",
        },
        extensionOverride: true,
      },
    }),
    "idle · Warming cache (0% continuation, expected savings -$0.003 -> stop; extension override)",
  );
  assert.equal(
    formatCacheWarming({
      mode: "streaming",
      status: { state: "inactive", reason: "model has no published cache lifetime" },
    }),
    "streaming · Inactive (model has no published cache lifetime)",
  );
});

test("formatStatus renders multi-line values with continuation lines", () => {
  const rendered = formatStatus([
    { label: "Skills", value: "2 loaded\n  check, review" },
    { label: "Theme", value: "nord-dark" },
  ]);
  const lines = rendered.split("\n");
  assert.match(lines[0], /^Skills:\s+2 loaded$/);
  assert.equal(lines[1], "  check, review");
  assert.match(lines[2], /^Theme:\s+nord-dark$/);
});

test("formatStatus colors semantic environment values", () => {
  const calls: string[] = [];
  const style = {
    fg: (color: string, text: string) => {
      calls.push(`${color}:${text}`);
      return text;
    },
    bold: (text: string) => text,
  };
  const rendered = formatStatus(
    [
      { label: "Model", value: "claude-fable-5" },
      { label: "Context usage", value: "59.9% (10,000 tokens) · details in /context" },
      { label: "Context usage", value: "60.0% (20,000 tokens) · details in /context" },
      { label: "Context usage", value: "85.1% (30,000 tokens) · details in /context" },
      { label: "MCP servers", value: "2 configured (see /mcp)" },
      { label: "Skills", value: "2 loaded\n  check, review" },
    ],
    style,
  );

  assert.match(rendered, /^Model:/m);
  assert.ok(calls.includes("accent:claude-fable-5"));
  assert.ok(calls.includes("success:59.9%"));
  assert.ok(calls.includes("warning:60.0%"));
  assert.ok(calls.includes("error:85.1%"));
  assert.ok(calls.includes("dim: (see /mcp)"));
  assert.ok(calls.includes("dim:  check, review"));
});

test("normalizePackageKey strips protocol and version while keeping scopes", () => {
  assert.equal(
    normalizePackageKey("npm:@tintinweb/pi-subagents@0.16.1"),
    "@tintinweb/pi-subagents",
  );
  assert.equal(normalizePackageKey("npm:pi-zentui@0.18.1"), "pi-zentui");
  assert.equal(
    normalizePackageKey("./packages/choco-pi-provider-synthetic"),
    "./packages/choco-pi-provider-synthetic",
  );
});

test("describePath reports missing files without throwing", () => {
  const missing = path.join(tmpdir(), "choco-pi-status-definitely-missing", "AGENTS.md");
  assert.match(describePath(missing, tmpdir()), /\(missing\)$/);
});

test("describePath exposes symlink targets", async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), "choco-pi-status-link-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const target = path.join(directory, "SYSTEM.md");
  const link = path.join(directory, "agent", "SYSTEM.md");
  await writeFile(target, "prompt");
  await rm(path.dirname(link), { recursive: true, force: true });
  const { mkdir } = await import("node:fs/promises");
  await mkdir(path.dirname(link), { recursive: true });
  await symlink(target, link);

  const description = describePath(link, directory);
  assert.match(description, /->/);
  assert.ok(description.includes(displaySuffix(target)) || description.includes(target));
});

function displaySuffix(filePath: string): string {
  return filePath.split(path.sep).slice(-2).join("/");
}

test("lookupModelRecord returns baseUrl from the agent models store", async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), "choco-pi-status-models-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const agentBase = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = directory;
  context.after(() => {
    if (agentBase === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = agentBase;
  });
  await writeFile(
    path.join(directory, "models-store.json"),
    JSON.stringify({
      synthetic: {
        models: [
          {
            id: "kimi",
            provider: "synthetic",
            baseUrl: "https://api.synthetic.new/v1",
            name: "Kimi",
          },
        ],
      },
    }),
  );
  const record = lookupModelRecord({ cwd: directory }, "synthetic", "kimi");
  assert.equal(record?.baseUrl, "https://api.synthetic.new/v1");
});

test("parseAgentFrontmatter reads model and thinking", () => {
  const frontmatter = parseAgentFrontmatter(
    "---\nname: reviewer\nmodel: anthropic/claude-opus\nthinking: high\nmodel_locked: true\n---\nbody",
  );
  assert.deepEqual(frontmatter, {
    model: "anthropic/claude-opus",
    thinking: "high",
  });
});

test("parseAgentFrontmatter falls back to deprecated default_* keys", () => {
  assert.deepEqual(
    parseAgentFrontmatter(
      "---\nname: reviewer\ndefault_model: anthropic/claude-opus\ndefault_thinking: high\n---\nbody",
    ),
    { model: "anthropic/claude-opus", thinking: "high" },
  );
  assert.deepEqual(
    parseAgentFrontmatter(
      "---\ndefault_model: old/model\nmodel: new/model\nthinking: low\ndefault_thinking: high\n---\n",
    ),
    { model: "new/model", thinking: "low" },
  );
});

test("agentLabels reports unreadable definitions instead of failing", async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), "choco-pi-status-agents-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const labels = agentLabels(path.join(directory, "missing"));
  assert.deepEqual(labels, []);
});

test("summarizeStatusRows includes session and model essentials", async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), "choco-pi-status-rows-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const ctx = makeExtensionCommandContext({
    cwd: directory,
    model: undefined,
    sessionManager: makeReadonlySessionManager({
      getSessionName: () => undefined,
      getSessionId: () => "session-1",
      getSessionFile: () => undefined,
      getHeader: () => ({
        type: "session",
        id: "session-1",
        timestamp: "2026-08-17T10:00:00Z",
        cwd: directory,
      }),
    }),
    getContextUsage: () => undefined,
    getSystemPromptOptions: () => ({ cwd: directory, contextFiles: [], skills: [] }),
  });
  const rows = summarizeStatusRows(ctx, "medium");
  const rendered = formatStatus(rows);
  assert.match(rendered, /Session ID:\s+session-1/);
  assert.match(rendered, /Model:\s+No model is currently selected/);
  assert.match(rendered, /Reasoning effort:\s+medium/);
  assert.match(rendered, /Context files:\s+none/);
  assert.match(rendered, /Skills:\s+none loaded/);
});

test("the Packages row counts package entries in string and object form", async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), "choco-pi-status-packages-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = path.join(directory, "agent");
  context.after(async () => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(directory, { recursive: true, force: true });
  });
  await mkdir(path.join(directory, "agent"));
  await writeFile(
    path.join(directory, "agent", "settings.json"),
    JSON.stringify({
      packages: [
        "npm:plain@1.0.0",
        { source: "npm:@scope/filtered@2.0.0", extensions: [] },
        { source: "npm:plain@1.1.0" },
        { extensions: [] },
      ],
    }),
  );
  const ctx = makeExtensionCommandContext({ cwd: directory, model: undefined });
  const packages = summarizeStatusRows(ctx, "medium").find((row) => row.label === "Packages");
  assert.match(packages?.value ?? "", /^2 configured · /);
});

test("condenseStatusRows keeps each row's headline and drops its inventory", () => {
  assert.deepEqual(
    condenseStatusRows([
      { label: "Skills", value: "2 loaded\n  check, review" },
      { label: "Agent roles", value: "1 defined\n  reviewer (opus, high)" },
      { label: "Theme", value: "nord-dark" },
    ]),
    [
      { label: "Skills", value: "2 loaded" },
      { label: "Agent roles", value: "1 defined" },
      { label: "Theme", value: "nord-dark" },
    ],
  );
});

test("context files report a count so the concise Status tab has a headline", async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), "choco-pi-status-files-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const ctx = makeExtensionCommandContext({
    cwd: directory,
    model: undefined,
    sessionManager: makeReadonlySessionManager({
      getSessionName: () => undefined,
      getSessionId: () => "session-1",
      getSessionFile: () => undefined,
      getHeader: () => null,
    }),
    getContextUsage: () => undefined,
    getSystemPromptOptions: () => ({
      cwd: directory,
      contextFiles: [
        { path: path.join(directory, "AGENTS.md"), content: "policy" },
        { path: path.join(directory, "src", "AGENTS.md"), content: "policy" },
      ],
      skills: [],
    }),
  });
  const rows = summarizeStatusRows(ctx, "medium");
  const files = rows.find((row) => row.label === "Context files");
  assert.equal(files?.value.split("\n")[0], "2 loaded");
  assert.match(formatStatus(condenseStatusRows(rows)), /Context files:\s+2 loaded$/m);
});

test("the context window label shows the soft cap from the model's recorded native window", () => {
  const model = { provider: "anthropic", id: "claude-opus-5-5", contextWindow: 800_000 };
  const registry = { find: () => ({ contextWindow: 800_000 }) };
  assert.equal(contextWindowLabel(registry, model), "800,000 tokens");
  recordNativeContextWindow(model, 1_000_000);
  assert.equal(contextWindowLabel(registry, model), "800,000 tokens · soft cap (native 1,000,000)");
  model.contextWindow = 1_000_000;
  assert.equal(contextWindowLabel(registry, model), "1,000,000 tokens");
});
