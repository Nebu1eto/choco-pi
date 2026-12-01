import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import {
  observedChildToolSurface,
  predictChildToolSurface,
  sameToolGuidance,
  withLiveSystemPrompt,
} from "../packages/choco-pi-subagents/src/agent-runner.ts";
import { buildAgentPrompt, buildToolGuidance } from "../packages/choco-pi-subagents/src/prompts.ts";
import type { AgentConfig } from "../packages/choco-pi-subagents/src/types.ts";

const ENV = { isGitRepo: true, branch: "main", platform: "darwin" };
const CONFIG: AgentConfig = {
  name: "implementer",
  description: "test agent",
  systemPrompt: "Implement the unit.",
  promptMode: "append",
  extensions: true,
  skills: false,
};

function subAgentBlock(prompt: string): string {
  return /<sub_agent_context>[\s\S]*?<\/sub_agent_context>/.exec(prompt)?.[0] ?? "";
}

const CODE_MODE = {
  codeMode: true,
  tools: ["exec", "wait", "exec_command", "apply_patch", "tool_search", "symbol_search"],
};

const CODE_MODE_WITH_READ_GREP = {
  codeMode: true,
  tools: [
    "exec",
    "wait",
    "exec_command",
    "apply_patch",
    "read",
    "grep",
    "tool_search",
    "symbol_search",
  ],
};

test("Code Mode guidance reflects available tools inside exec and mentions searchTools()", () => {
  const fullBlock = subAgentBlock(
    buildAgentPrompt(CONFIG, "/repo", ENV, "PARENT", { toolSurface: CODE_MODE_WITH_READ_GREP }),
  );
  assert.ok(fullBlock.length > 0);
  assert.doesNotMatch(fullBlock, /Use the (?:read|grep|edit|write|find) tool/);
  assert.match(
    fullBlock,
    /Read and search files with tools\.read, tools\.grep, or tools\.exec_command inside exec/,
  );
  assert.match(fullBlock, /Edit files with tools\.apply_patch inside exec/);
  assert.match(fullBlock, /searchTools\(\) or tool_search finds the rest/);

  const block = subAgentBlock(
    buildAgentPrompt(CONFIG, "/repo", ENV, "PARENT", { toolSurface: CODE_MODE }),
  );
  assert.ok(block.length > 0);
  assert.doesNotMatch(block, /Use the (?:read|grep|edit|write|find) tool/);
  assert.match(block, /tools\.exec_command \(rg, sed -n\) inside exec/);
  assert.match(block, /Edit files with tools\.apply_patch inside exec/);
  assert.match(block, /searchTools\(\) or tool_search finds the rest/);

  assert.deepEqual(buildToolGuidance({ codeMode: true, tools: ["exec", "read", "grep"] }), [
    "Read and search files with tools.read and tools.grep inside exec",
    "Call Pi tools as tools.<name> inside exec; the exec description lists them, and searchTools() finds the rest",
  ]);
  assert.deepEqual(buildToolGuidance({ codeMode: true, tools: ["exec", "read", "exec_command"] }), [
    "Read files with tools.read and search files with tools.exec_command (rg) inside exec",
    "Call Pi tools as tools.<name> inside exec; the exec description lists them, and searchTools() finds the rest",
  ]);
  assert.deepEqual(buildToolGuidance({ codeMode: true, tools: ["exec", "read"] }), [
    "Read files with tools.read inside exec",
    "Call Pi tools as tools.<name> inside exec; the exec description lists them, and searchTools() finds the rest",
  ]);
  assert.deepEqual(buildToolGuidance({ codeMode: true, tools: ["exec", "grep", "exec_command"] }), [
    "Search files with tools.grep and read files with tools.exec_command (sed -n) inside exec",
    "Call Pi tools as tools.<name> inside exec; the exec description lists them, and searchTools() finds the rest",
  ]);
  assert.deepEqual(buildToolGuidance({ codeMode: true, tools: ["exec", "grep"] }), [
    "Search files with tools.grep inside exec",
    "Call Pi tools as tools.<name> inside exec; the exec description lists them, and searchTools() finds the rest",
  ]);
  assert.deepEqual(buildToolGuidance({ codeMode: true, tools: ["exec"] }), [
    "Code Mode has no read or grep tool",
    "Call Pi tools as tools.<name> inside exec; the exec description lists them, and searchTools() finds the rest",
  ]);
  assert.deepEqual(
    buildToolGuidance({
      codeMode: true,
      tools: ["exec", "read", "grep", "exec_command", "ast_grep_search", "tool_search"],
    }),
    [
      "Read and search files with tools.read, tools.grep, or tools.exec_command inside exec",
      "Default to tools.ast_grep_search for code search (definitions, call sites, syntax patterns, symbols) rather than tools.grep or shell grep/rg; use tools.grep for plain-text, literal, log, config, or non-code searches",
      "Call Pi tools as tools.<name> inside exec; the exec description lists them, and searchTools() or tool_search finds the rest",
    ],
  );
  assert.deepEqual(
    buildToolGuidance({
      codeMode: true,
      tools: ["exec", "read", "ast_grep_search"],
    }),
    [
      "Read files with tools.read inside exec",
      "Default to tools.ast_grep_search for code search (definitions, call sites, syntax patterns, symbols) inside exec",
      "Call Pi tools as tools.<name> inside exec; the exec description lists them, and searchTools() finds the rest",
    ],
  );
  assert.equal(
    sameToolGuidance(
      { codeMode: true, tools: ["exec", "read", "grep", "ast_grep_search"] },
      { codeMode: true, tools: ["ast_grep_search", "grep", "read", "exec"] },
    ),
    true,
  );
  assert.equal(
    sameToolGuidance(
      { codeMode: true, tools: ["exec", "read", "grep", "ast_grep_search"] },
      { codeMode: true, tools: ["exec", "read", "grep"] },
    ),
    false,
  );
});

test("normal-mode guidance lists only present tools including grep when available", () => {
  assert.deepEqual(buildToolGuidance({ codeMode: false, tools: ["read", "bash", "find", "ls"] }), [
    "Use the read tool instead of cat/head/tail",
    "Use the find tool instead of bash find/ls for file search",
  ]);
  assert.deepEqual(buildToolGuidance({ codeMode: false, tools: ["read", "grep", "find", "ls"] }), [
    "Use the read tool instead of cat/head/tail",
    "Use the find tool instead of bash find/ls for file search",
    "Use the grep tool instead of bash grep/rg for content search",
  ]);
  const block = subAgentBlock(
    buildAgentPrompt(CONFIG, "/repo", ENV, "PARENT", {
      toolSurface: { codeMode: false, tools: ["read", "bash", "edit", "write", "tool_search"] },
    }),
  );
  assert.doesNotMatch(block, /grep/);
  assert.match(block, /Use the edit tool/);
  assert.match(block, /Use tool_search to find tools/);
});

test("guidance is byte-identical for the same mode and tool set, whatever the order", () => {
  const first = buildAgentPrompt(CONFIG, "/repo", ENV, "PARENT", {
    toolSurface: CODE_MODE_WITH_READ_GREP,
  });
  const second = buildAgentPrompt(CONFIG, "/repo", ENV, "PARENT", {
    toolSurface: { codeMode: true, tools: [...CODE_MODE_WITH_READ_GREP.tools].reverse() },
  });
  assert.equal(subAgentBlock(first), subAgentBlock(second));
});

test("a child of a Code Mode parent is predicted to run in Code Mode", () => {
  const predicted = predictChildToolSurface({
    parentActiveTools: ["exec", "wait", "tool_search"],
    extensionsEnabled: true,
    toolNames: ["read", "bash", "edit", "write", "grep", "find", "ls"],
  });
  assert.equal(predicted.codeMode, true);
  assert.deepEqual(predicted.tools, [
    "exec",
    "wait",
    "exec_command",
    "apply_patch",
    "read",
    "grep",
    "tool_search",
  ]);
  assert.equal(sameToolGuidance(predicted, CODE_MODE_WITH_READ_GREP), true);

  const readOnlyPredicted = predictChildToolSurface({
    parentActiveTools: ["exec", "wait", "tool_search"],
    extensionsEnabled: true,
    toolNames: ["read", "find", "ls"],
    disallowedTools: ["grep"],
  });
  assert.deepEqual(readOnlyPredicted, {
    codeMode: true,
    tools: ["exec", "wait", "exec_command", "apply_patch", "read", "tool_search"],
  });
  assert.equal(
    sameToolGuidance(readOnlyPredicted, {
      codeMode: true,
      tools: ["exec", "wait", "exec_command", "apply_patch", "read", "tool_search", "find", "ls"],
    }),
    true,
  );

  assert.deepEqual(
    predictChildToolSurface({
      parentActiveTools: ["exec", "wait"],
      extensionsEnabled: false,
      toolNames: ["read", "grep", "find", "ls"],
    }),
    { codeMode: false, tools: ["read", "grep", "find", "ls"] },
  );
});

test("the observed surface replaces a wrong prediction and keeps out unreachable tools", () => {
  const observed = observedChildToolSurface(
    {
      getActiveToolNames: () => ["exec", "wait", "tool_search"],
      getAllTools: () => [{ name: "exec_command" }, { name: "apply_patch" }, { name: "secret" }],
    },
    (name) => name !== "secret",
  );
  assert.equal(observed.codeMode, true);
  assert.ok(!observed.tools.includes("secret"));
  assert.equal(sameToolGuidance({ codeMode: false, tools: ["read", "edit"] }, observed), false);
  assert.equal(sameToolGuidance(CODE_MODE, observed), true);
});

test("a prompt recomposed after binding reaches the session through the live loader", async () => {
  const root = await mkdtemp(join(tmpdir(), "choco-pi-live-prompt-"));
  try {
    let prompt = "PREDICTED GUIDANCE";
    const settingsManager = SettingsManager.inMemory({});
    const inner = new DefaultResourceLoader({
      cwd: root,
      agentDir: root,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPromptOverride: () => prompt,
      appendSystemPromptOverride: () => [],
    });
    await inner.reload();
    const modelRuntime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsStore: new InMemoryModelsStore(),
      allowModelNetwork: false,
      refreshOnCreate: false,
      modelsPath: null,
    });
    const { session } = await createAgentSession({
      cwd: root,
      agentDir: root,
      modelRuntime,
      settingsManager,
      resourceLoader: withLiveSystemPrompt(inner, () => prompt),
      sessionManager: SessionManager.inMemory(root),
    });
    try {
      await session.bindExtensions({});
      assert.match(session.systemPrompt, /PREDICTED GUIDANCE/);
      prompt = "OBSERVED GUIDANCE";
      session.setActiveToolsByName(session.getActiveToolNames());
      assert.match(session.systemPrompt, /OBSERVED GUIDANCE/);
      assert.doesNotMatch(session.systemPrompt, /PREDICTED GUIDANCE/);
    } finally {
      session.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
