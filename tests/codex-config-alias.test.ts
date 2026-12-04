import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { parseJsonValue } from "@choco-pi/shared/json";

import { configPathsAliasSameFile } from "../packages/choco-pi-codex/src/adapter/activation/config-path-alias.ts";
import {
  clearFolderCodexConversionConfig,
  hasFolderCodexConversionConfig,
  materializeFolderCodexConversionConfig,
} from "../packages/choco-pi-codex/src/adapter/activation/config-store.ts";

const CONFIG_BASENAME = "choco-pi-codex.json";

const PROFILE_CONFIG = `${JSON.stringify(
  {
    ui: { statusLine: false },
    openai: { fast: false, cacheKeepalive: true },
  },
  null,
  2,
)}\n`;

function useAgentDir(context: test.TestContext, agentDir: string): void {
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  context.after(() => {
    if (previousAgentDir === undefined) Reflect.deleteProperty(process.env, "PI_CODING_AGENT_DIR");
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  });
}

async function scratch(context: test.TestContext, prefix: string): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  context.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("a symlinked global config aliases the file it points at", async (context) => {
  const root = await scratch(context, "codex-alias-unit-");
  const target = path.join(root, "target.json");
  const link = path.join(root, "link.json");
  const other = path.join(root, "other.json");
  await writeFile(target, "{}\n");
  await writeFile(other, "{}\n");
  await symlink(target, link);
  assert.equal(configPathsAliasSameFile(link, target), true);
  assert.equal(configPathsAliasSameFile(target, other), false);
  assert.equal(configPathsAliasSameFile(target, path.join(root, "missing.json")), false);
});

test("folder-settings operations leave an aliased global profile alone", async (context) => {
  const root = await scratch(context, "codex-alias-");
  const cwd = path.join(root, "checkout");
  const agentDir = path.join(root, "agent");
  const projectConfigPath = path.join(cwd, ".pi", CONFIG_BASENAME);
  await mkdir(path.dirname(projectConfigPath), { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await writeFile(projectConfigPath, PROFILE_CONFIG);
  await symlink(projectConfigPath, path.join(agentDir, CONFIG_BASENAME));
  useAgentDir(context, agentDir);

  assert.equal(
    hasFolderCodexConversionConfig(cwd, true),
    false,
    "the profile config is the global layer, not folder settings",
  );
  const materialized = await materializeFolderCodexConversionConfig(cwd, true);
  assert.equal(materialized.ok, false, "materializing would rewrite the profile");
  const cleared = await clearFolderCodexConversionConfig(cwd, true);
  assert.equal(cleared.ok, true, "clearing is a safe no-op");
  assert.equal(
    await readFile(projectConfigPath, "utf-8"),
    PROFILE_CONFIG,
    "the tracked profile config keeps every setting",
  );
});

test("a real folder config still clears down to project-only settings", async (context) => {
  const root = await scratch(context, "codex-folder-");
  const cwd = path.join(root, "project");
  const agentDir = path.join(root, "agent");
  const projectConfigPath = path.join(cwd, ".pi", CONFIG_BASENAME);
  await mkdir(path.dirname(projectConfigPath), { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await writeFile(path.join(agentDir, CONFIG_BASENAME), PROFILE_CONFIG);
  await writeFile(
    projectConfigPath,
    `${JSON.stringify({ ui: { statusLine: true }, openai: { fast: true, cacheKeepalive: true } })}\n`,
  );
  useAgentDir(context, agentDir);

  assert.equal(hasFolderCodexConversionConfig(cwd, true), true);
  const cleared = await clearFolderCodexConversionConfig(cwd, true);
  assert.equal(cleared.ok, true);
  assert.deepEqual(
    parseJsonValue(await readFile(projectConfigPath, "utf-8")),
    { openai: { cacheKeepalive: true } },
    "owned keys go, the project-only keepalive stays",
  );
});
