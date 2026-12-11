import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createEventBus, createExtensionRuntime } from "@earendil-works/pi-coding-agent";
import { loadExtensionFromFactory } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js";
import googleAntigravityRetired, {
  authFilePath,
  RETIRED_GOOGLE_OAUTH_WARNING,
} from "../profile/extensions/google-antigravity-retired.ts";

type Notice = { message: string; level: string | undefined };

async function useAgentDir(t: TestContext): Promise<string> {
  const agentDir = await mkdtemp(path.join(tmpdir(), "choco-pi-retired-google-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(agentDir, { recursive: true, force: true });
  });
  return agentDir;
}

async function writeAuthFile(agentDir: string, contents: string): Promise<void> {
  await writeFile(authFilePath(agentDir), contents, { mode: 0o600 });
}

async function startSessions(count: number, oauthProvider = false): Promise<Notice[]> {
  const notices: Notice[] = [];
  const extension = await loadExtensionFromFactory(
    googleAntigravityRetired,
    "/tmp/choco-pi-retired-google",
    createEventBus(),
    createExtensionRuntime(),
    "<inline:google-antigravity-retired>",
  );
  const ctx = {
    hasUI: true,
    ui: {
      notify: (message: string, level?: string) => {
        notices.push({ message, level });
      },
    },
    modelRegistry: {
      getProvider: () => ({ auth: oauthProvider ? { oauth: {} } : { apiKey: {} } }),
    },
  };
  for (let index = 0; index < count; index += 1) {
    for (const handler of extension.handlers.get("session_start") ?? []) {
      await handler({ type: "session_start" }, ctx);
    }
    await delay(50);
  }
  return notices;
}

test("a leftover Google OAuth credential warns once across session starts", async (t) => {
  const agentDir = await useAgentDir(t);
  await writeAuthFile(
    agentDir,
    JSON.stringify({ google: { type: "oauth", access: "a", refresh: "r", expires: 1 } }),
  );
  assert.deepEqual(await startSessions(3), [
    { message: RETIRED_GOOGLE_OAUTH_WARNING, level: "warning" },
  ]);
});

test("a Google API key, another provider's OAuth, or a provider with its own OAuth stays silent", async (t) => {
  const agentDir = await useAgentDir(t);
  await writeAuthFile(
    agentDir,
    JSON.stringify({ google: { type: "api_key", key: "k" }, anthropic: { type: "oauth" } }),
  );
  assert.deepEqual(await startSessions(1), []);
  await writeAuthFile(agentDir, JSON.stringify({ google: { type: "oauth" } }));
  assert.deepEqual(await startSessions(1, true), []);
  await writeAuthFile(agentDir, "not json");
  assert.deepEqual(await startSessions(1), []);
});
