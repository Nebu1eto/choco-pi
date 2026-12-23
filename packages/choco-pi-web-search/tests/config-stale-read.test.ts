import assert from "node:assert/strict";
import fsPromises, { mkdtemp, readFile, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const agentDir = await mkdtemp(join(tmpdir(), "choco-pi-config-stale-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
const { getCachedWebSearchConfig, loadWebSearchConfig, saveWebSearchConfig } =
  await import("../config-loader.ts");

after(async () => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  await rm(agentDir, { recursive: true, force: true });
});

test("a read that began before a save does not replace the saved setting", async (t) => {
  await saveWebSearchConfig({ provider: "exa" });
  const oldText = await readFile(join(agentDir, "settings.json"), "utf8");
  const held = Promise.withResolvers<string>();
  const mocked = t.mock.method(fsPromises, "readFile", () => held.promise);
  syncBuiltinESMExports();
  const olderRead = loadWebSearchConfig({ fresh: true });
  assert.equal(mocked.mock.callCount(), 1);
  mocked.mock.restore();
  syncBuiltinESMExports();

  await saveWebSearchConfig({ provider: "kagi" });
  held.resolve(oldText);
  await olderRead;
  assert.equal(getCachedWebSearchConfig().provider, "kagi");

  await loadWebSearchConfig({ fresh: true });
  assert.equal(getCachedWebSearchConfig().provider, "kagi");
});

const settingsWith = (provider: string) => JSON.stringify({ chocoPi: { webSearch: { provider } } });

function startHeldReads(t: test.TestContext) {
  const older = Promise.withResolvers<string>();
  const newer = Promise.withResolvers<string>();
  const texts = [older.promise, newer.promise];
  const mocked = t.mock.method(fsPromises, "readFile", () => texts.shift());
  syncBuiltinESMExports();
  const olderRead = loadWebSearchConfig({ fresh: true });
  const newerRead = loadWebSearchConfig({ fresh: true });
  assert.equal(mocked.mock.callCount(), 2);
  mocked.mock.restore();
  syncBuiltinESMExports();
  return { older, newer, olderRead, newerRead };
}

test("an older read that finishes last does not replace a newer read", async (t) => {
  const { older, newer, olderRead, newerRead } = startHeldReads(t);
  newer.resolve(settingsWith("kagi"));
  await newerRead;
  older.resolve(settingsWith("exa"));
  await olderRead;
  assert.equal(getCachedWebSearchConfig().provider, "kagi");
});

test("a newer read that failed does not keep out an older read that succeeds", async (t) => {
  const { older, newer, olderRead, newerRead } = startHeldReads(t);
  newer.resolve(JSON.stringify({ chocoPi: 1 }));
  await assert.rejects(newerRead, /chocoPi is not a JSON object/);
  older.resolve(settingsWith("exa"));
  await olderRead;
  assert.equal(getCachedWebSearchConfig().provider, "exa");
});
