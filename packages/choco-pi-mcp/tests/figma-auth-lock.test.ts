import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { withAuthFileLock } from "@choco-pi/shared/auth-file-lock";
import { writeAuthToken } from "../figma/common/auth-config.ts";

async function createAuthFolder(context: TestContext): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "figma-auth-lock-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const figmaToken = { authPath: ["figma", "token"], token: "FAKE-FIGMA" } as const;

test("storing a token waits for the auth.json lock and keeps what its holder wrote", async (t) => {
  const authFile = path.join(await createAuthFolder(t), "auth.json");
  await writeFile(authFile, JSON.stringify({ codex: "FAKE-OLD" }), { mode: 0o600 });
  let stored = Promise.resolve();
  await withAuthFileLock(authFile, async () => {
    stored = writeAuthToken({ ...figmaToken, authFile });
    await Promise.race([stored, delay(300)]);
    await writeFile(authFile, JSON.stringify({ codex: "FAKE-NEW" }));
  });
  await stored;
  assert.deepEqual(JSON.parse(await readFile(authFile, "utf8")), {
    codex: "FAKE-NEW",
    figma: { token: "FAKE-FIGMA" },
  });
  assert.equal((await stat(authFile)).mode & 0o777, 0o600);
});

test("storing a token creates a missing auth.json, also behind a symlink, with mode 600", async (t) => {
  const root = await createAuthFolder(t);
  const target = path.join(root, "target.json");
  const authFile = path.join(root, "auth.json");
  await symlink(target, authFile);
  await writeAuthToken({ ...figmaToken, authFile });
  assert.deepEqual(JSON.parse(await readFile(target, "utf8")), { figma: { token: "FAKE-FIGMA" } });
  assert.equal((await stat(target)).mode & 0o777, 0o600);
});
