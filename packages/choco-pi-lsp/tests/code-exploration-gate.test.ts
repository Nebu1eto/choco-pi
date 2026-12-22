import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import {
  CodeExplorationGate,
  type CodeExplorationPreflight,
  type CodeExplorationGateMode,
  PREFLIGHT_AVAILABLE_CHANNEL,
  PREFLIGHT_REQUEST_CHANNEL,
  registerCodeExplorationPreflight,
} from "../clients/code-exploration-gate.ts";
import type { LspBoundaryValue } from "../clients/runtime-guards.ts";

interface GateInput {
  readonly path?: string;
  readonly paths?: string[];
  readonly symbol?: string;
  readonly query?: string;
  readonly offset?: number;
  readonly limit?: number;
  readonly pattern?: string;
  readonly glob?: string;
}

interface FakeResult {
  readonly content: Array<{ type: string; text: string }>;
  readonly isError?: boolean;
  readonly details?: Readonly<Record<string, number | boolean>>;
}

interface FakeContext {
  readonly cwd: string;
}

const SEMANTIC = ["read", "grep", "bash", "ast_grep_outline", "read_symbol", "symbol_search"];

async function workspace(t: TestContext): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "code-gate-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const big = Array.from({ length: 200 }, (_, index) => `export const v${index} = ${index};`).join(
    "\n",
  );
  await mkdir(path.join(root, "src"));
  await mkdir(path.join(root, "node_modules"));
  await writeFile(path.join(root, "src/big.ts"), big);
  await writeFile(path.join(root, "src/small.ts"), "export const a = 1;\n");
  await writeFile(path.join(root, "README.md"), big);
  await writeFile(path.join(root, "node_modules/dep.ts"), big);
  return root;
}

function createGate(options: { tools?: string[]; mode?: CodeExplorationGateMode } = {}) {
  const state = { turn: 0 };
  const tools = options.tools ?? SEMANTIC;
  const gate = new CodeExplorationGate({
    isEnabled: () => true,
    getTurn: () => state.turn,
    getActiveTools: () => tools,
    getRegisteredTools: () => tools,
    getMode: () => options.mode ?? "block",
  });
  return { gate, state };
}

function semanticTool(name: string, result: FakeResult) {
  return {
    name,
    execute(
      _id: string,
      _params: GateInput,
      _signal: AbortSignal | undefined,
      _update: undefined,
      _ctx: FakeContext,
    ): Promise<FakeResult> {
      return Promise.resolve(result);
    },
  };
}

test("gates large workspace source reads until semantic exploration or fallback", async (t) => {
  const cwd = await workspace(t);
  const { gate } = createGate();
  const read = (input: GateInput) => gate.check({ toolName: "read", input, cwd });
  const blocked = await read({ path: "src/big.ts" });
  assert.equal(blocked.action, "block");
  assert.match(blocked.action === "block" ? blocked.reason : "", /src\/big\.ts is a 200-line/);
  assert.match(blocked.action === "block" ? blocked.reason : "", /ast_grep_outline\(\{ paths: \[/);
  for (const input of [
    { path: "README.md" },
    { path: "node_modules/dep.ts" },
    { path: "src/small.ts" },
    { path: path.join(tmpdir(), "elsewhere.ts") },
  ]) {
    assert.deepEqual(await read(input), { action: "allow" }, JSON.stringify(input));
  }
  const shell = (command: string) => gate.check({ toolName: "bash", input: { command }, cwd });
  assert.equal((await shell("sed -n 1,40p src/big.ts")).action, "block");
  assert.equal((await shell("cat > src/big.ts <<'EOF'\ncat src/big.ts\nEOF")).action, "allow");
  assert.equal((await shell("cd node_modules && cat dep.ts")).action, "allow");

  const outline = semanticTool("ast_grep_outline", {
    content: [{ type: "text", text: "outline" }],
    details: { files: 1, items: 3 },
  });
  gate.instrument(outline);
  await outline.execute("1", { paths: ["src/big.ts"] }, undefined, undefined, { cwd });
  assert.equal((await read({ path: "src/big.ts", offset: 10, limit: 80 })).action, "allow");
  assert.equal((await shell("sed -n 10,60p src/big.ts")).action, "allow");
  assert.equal((await read({ path: "src/big.ts" })).action, "block");

  const readSymbol = semanticTool("read_symbol", { content: [], isError: true });
  gate.instrument(readSymbol);
  await readSymbol.execute("2", { path: "src/big.ts", symbol: "x" }, undefined, undefined, { cwd });
  assert.equal((await read({ path: "src/big.ts" })).action, "allow");
});

test("gates identifier searches of workspace code until a semantic search finds nothing or fails", async (t) => {
  const cwd = await workspace(t);
  const { gate, state } = createGate();
  const grep = (input: GateInput) => gate.check({ toolName: "grep", input, cwd });
  const shell = (command: string) => gate.check({ toolName: "bash", input: { command }, cwd });
  const blocked = await grep({ pattern: "handleToolCall" });
  assert.equal(blocked.action, "block");
  assert.match(
    blocked.action === "block" ? blocked.reason : "",
    /symbol_search\(\{ query: "handleToolCall" \}\)/,
  );
  assert.equal((await shell("rg -n handleToolCall --type ts src")).action, "block");
  for (const allowed of [
    grep({ pattern: "connection refused by peer" }),
    grep({ pattern: "handleToolCall", glob: "*.md" }),
    grep({ pattern: "handleToolCall", path: "README.md" }),
    shell("git diff -- src && git log --oneline -5"),
    shell("rg --files -g '*.ts'"),
    shell("git show HEAD:src/big.ts | grep -n handleToolCall"),
    shell("rg handleToolCall node_modules"),
  ]) {
    assert.equal((await allowed).action, "allow");
  }

  const found = semanticTool("symbol_search", {
    content: [{ type: "text", text: "src/big.ts: handleToolCall" }],
  });
  gate.instrument(found);
  await found.execute("2", { query: "handleToolCall" }, undefined, undefined, { cwd });
  assert.equal((await grep({ pattern: "handleToolCall" })).action, "block");
  assert.equal((await grep({ pattern: "connection refused by peer" })).action, "allow");

  const search = semanticTool("symbol_search", {
    content: [{ type: "text", text: 'No files matched "handleToolCall".' }],
    details: { available: true, count: 0 },
  });
  gate.instrument(search);
  await search.execute("3", { query: "handleToolCall" }, undefined, undefined, { cwd });
  state.turn += 1;
  assert.equal((await grep({ pattern: "handleToolCall" })).action, "allow");
  assert.equal((await shell("rg -n handleToolCall src")).action, "allow");
  state.turn += 1;
  assert.equal((await grep({ pattern: "handleToolCall" })).action, "block");

  const failed = semanticTool("ast_grep_search", {
    content: [{ type: "text", text: "ast-grep unavailable" }],
    isError: true,
  });
  gate.instrument(failed);
  await failed.execute("4", { pattern: "handleToolCall" }, undefined, undefined, { cwd });
  assert.equal((await grep({ pattern: "handleToolCall" })).action, "allow");
});

test("gates shell_start, input redirections, source globs, and long first lines", async (t) => {
  const cwd = await workspace(t);
  const tail = Array.from({ length: 200 }, (_, index) => `const w${index} = ${index};`).join("\n");
  await writeFile(path.join(cwd, "src/wide.ts"), `${"x".repeat(70 * 1024)}\n${tail}`);
  const { gate } = createGate();
  const blocked = [
    { toolName: "shell_start", input: { command: "cat src/big.ts" } },
    { toolName: "shell_start", input: { command: "cat big.ts", cwd: "src" } },
    { toolName: "bash", input: { command: "cat < src/big.ts" } },
    { toolName: "bash", input: { command: "sed -n '1,50p' <src/big.ts" } },
    { toolName: "bash", input: { command: "cat src/*.ts" } },
    { toolName: "read", input: { path: "src/wide.ts" } },
  ];
  for (const { toolName, input } of blocked)
    assert.equal(
      (await gate.check({ toolName, input, cwd })).action,
      "block",
      JSON.stringify(input),
    );
  for (const command of ["cat src/*.md", "cat node_modules/*.ts", "cat < README.md"])
    assert.equal((await gate.check({ toolName: "bash", input: { command }, cwd })).action, "allow");
});

test("grep allows small explicit files and text-only globs", async (t) => {
  const cwd = await workspace(t);
  const { gate } = createGate();
  const grep = (input: GateInput) => gate.check({ toolName: "grep", input, cwd });
  assert.equal((await grep({ pattern: "handleToolCall", path: "src/small.ts" })).action, "allow");
  assert.equal((await grep({ pattern: "handleToolCall", glob: "*.log" })).action, "allow");
  assert.equal((await grep({ pattern: "handleToolCall", path: "src/big.ts" })).action, "block");
});

test("closes unbounded sed/tail, declaration grep, @ paths, and stale edit unlocks", async (t) => {
  const cwd = await workspace(t);
  const { gate } = createGate();
  const read = (input: GateInput) => gate.check({ toolName: "read", input, cwd });
  const grep = (input: GateInput) => gate.check({ toolName: "grep", input, cwd });
  const shell = (command: string) => gate.check({ toolName: "bash", input: { command }, cwd });
  const slice = { path: "src/big.ts", offset: 1, limit: 40 };
  await mkdir(path.join(cwd, "@types"));
  await writeFile(
    path.join(cwd, "@types/global.d.ts"),
    await readFile(path.join(cwd, "src/big.ts")),
  );
  assert.equal((await read({ path: "@types/global.d.ts" })).action, "block");
  assert.equal(
    (await grep({ pattern: "handleToolCall", path: "@types/global.d.ts" })).action,
    "block",
  );
  assert.equal((await read({ path: "@src/big.ts" })).action, "allow");
  assert.equal(
    (await grep({ path: "src/big.ts", pattern: "export function handleToolCall" })).action,
    "block",
  );
  assert.equal(
    (await grep({ path: "src/big.ts", pattern: "connection refused by peer" })).action,
    "allow",
  );
  assert.equal((await shell("sed -i '' 's/a/b/' src/big.ts")).action, "allow");

  const diagnostics = semanticTool("lsp_diagnostics", { content: [{ type: "text", text: "ok" }] });
  gate.instrument(diagnostics);
  await diagnostics.execute("1", { path: "src/big.ts" }, undefined, undefined, { cwd });
  assert.equal((await read(slice)).action, "block");

  const generation = gate.generation;
  gate.reset();
  gate.recordEditBlocked("edit", { path: "src/big.ts" }, cwd, generation);
  assert.equal((await read(slice)).action, "block");

  const outline = semanticTool("ast_grep_outline", {
    content: [
      {
        type: "text",
        text: JSON.stringify({ outline: [{ path: path.join(cwd, "src/big.ts"), items: [{}] }] }),
      },
    ],
  });
  gate.instrument(outline);
  await outline.execute("2", { paths: ["src"] }, undefined, undefined, { cwd });
  assert.equal((await read(slice)).action, "allow");
  assert.equal((await shell("tail -n 20 src/big.ts")).action, "allow");
  for (const command of ["sed '' src/big.ts", "tail -n+1 src/big.ts", "tail --lines=+1 src/big.ts"])
    assert.equal((await shell(command)).action, "block", command);
});

test("ignores semantic outcomes that settle after a reset", async (t) => {
  const cwd = await workspace(t);
  const { gate } = createGate();
  let settle: (result: FakeResult) => void = () => undefined;
  const pending = new Promise<FakeResult>((resolve) => {
    settle = resolve;
  });
  const search = {
    name: "symbol_search",
    execute: (
      _id: string,
      _params: GateInput,
      _signal: AbortSignal | undefined,
      _update: undefined,
      _ctx: FakeContext,
    ): Promise<FakeResult> => pending,
  };
  gate.instrument(search);
  const running = search.execute("1", { query: "handleToolCall" }, undefined, undefined, { cwd });
  gate.reset();
  settle({ content: [], details: { count: 0 } });
  await running;
  const verdict = await gate.check({ toolName: "grep", input: { pattern: "handleToolCall" }, cwd });
  assert.equal(verdict.action, "block");
});

test("never gates sessions without semantic tools or with the gate off", async (t) => {
  const cwd = await workspace(t);
  for (const { gate } of [
    createGate({ tools: ["read", "grep", "bash"] }),
    createGate({ mode: "off" }),
  ]) {
    assert.equal(
      (await gate.check({ toolName: "read", input: { path: "src/big.ts" }, cwd })).action,
      "allow",
    );
    assert.equal(
      (await gate.check({ toolName: "grep", input: { pattern: "foo" }, cwd })).action,
      "allow",
    );
  }
});

test("Code Mode preflight blocks nested tools.read through the broker", async (t) => {
  const cwd = await workspace(t);
  const { gate } = createGate({ tools: ["exec", "ast_grep_outline"] });
  const handlers = new Map<string, (data: LspBoundaryValue) => void>();
  const registered: CodeExplorationPreflight[] = [];
  const broker = {
    protocol: "@howaboua/pi-codex-conversion/code-mode-preflight/v1",
    isActive: () => true,
    register: (preflight: CodeExplorationPreflight) => {
      registered.push(preflight);
      return () => registered.splice(registered.indexOf(preflight), 1);
    },
  };
  const events = {
    on: (channel: string, handler: (data: LspBoundaryValue) => void) => {
      handlers.set(channel, handler);
      return () => handlers.delete(channel);
    },
    emit: (channel: string) => {
      if (channel === PREFLIGHT_REQUEST_CHANNEL)
        handlers.get(PREFLIGHT_AVAILABLE_CHANNEL)?.(broker);
    },
  };
  const dispose = registerCodeExplorationPreflight(events, gate);
  const [preflight] = registered;
  assert.ok(preflight);
  const verdict = await preflight({ toolName: "read", input: { path: "src/big.ts" }, cwd });
  assert.equal(verdict?.block, true);
  assert.equal(await preflight({ toolName: "read", input: { path: "README.md" }, cwd }), undefined);
  dispose();
  assert.equal(registered.length, 0);
});

test("gates native read when literal @ path resolves through Unicode-space fallback", async (t) => {
  const cwd = await workspace(t);
  const big = Array.from({ length: 200 }, (_, index) => `export const n${index} = ${index};`).join(
    "\n",
  );
  await mkdir(path.join(cwd, "@src"));
  await writeFile(path.join(cwd, "@src/large file.ts"), big);
  const { gate } = createGate();
  const blocked = await gate.check({
    toolName: "read",
    input: { path: "@src/large\u00a0file.ts" },
    cwd,
  });
  assert.equal(blocked.action, "block");
  const outline = semanticTool("ast_grep_outline", {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          outline: [{ path: "@src/large file.ts", items: [{ name: "n0" }] }],
        }),
      },
    ],
  });
  gate.instrument(outline);
  await outline.execute("1", { paths: ["@src/large file.ts"] }, undefined, undefined, { cwd });
  const allowedSlice = await gate.check({
    toolName: "read",
    input: { path: "@src/large\u00a0file.ts", offset: 1, limit: 40 },
    cwd,
  });
  assert.equal(allowedSlice.action, "allow");
});
