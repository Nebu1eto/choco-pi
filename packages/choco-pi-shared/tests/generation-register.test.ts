import assert from "node:assert/strict";
import fsPromises, { chmod, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { publishGeneration, readGeneration } from "../src/generation-register.ts";

async function createRegister(context: TestContext): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "generation-register-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  return path.join(root, "register");
}

async function publishUpTo(directory: string, last: number): Promise<void> {
  for (let generation = 0; generation < last; generation += 1) {
    assert.equal(await publishGeneration(directory, generation, `record ${generation + 1}`), true);
  }
}

test("of many publishers that read the same generation exactly one wins", async (t) => {
  const directory = await createRegister(t);
  assert.deepEqual(await readGeneration(directory), { generation: 0, text: undefined });
  for (let expected = 0; expected < 5; expected += 1) {
    const texts = Array.from({ length: 12 }, (_, index) => `publisher ${index}`);
    const wins = await Promise.all(
      texts.map((text) => publishGeneration(directory, expected, text)),
    );
    assert.equal(wins.filter(Boolean).length, 1);
    assert.deepEqual(await readGeneration(directory), {
      generation: expected + 1,
      text: texts[wins.indexOf(true)],
    });
  }
});

test("a stale publisher loses, also when the generation it wants was already pruned", async (t) => {
  const directory = await createRegister(t);
  await publishUpTo(directory, 12);
  const kept = (await readdir(directory)).sort();
  assert.equal(kept.length, 8);
  assert.equal(kept.includes("gen-2.json"), false);
  assert.equal(await publishGeneration(directory, 1, "stale"), false);
  assert.equal(await publishGeneration(directory, 10, "stale"), false);
  assert.deepEqual((await readdir(directory)).sort(), kept);
  assert.deepEqual(await readGeneration(directory), { generation: 12, text: "record 12" });
});

test("a publisher whose record was already replaced still learns that it took effect", async (t) => {
  const directory = await createRegister(t);
  const readDirectory = fsPromises.readdir;
  let isFirst = true;
  const listing = t.mock.method(fsPromises, "readdir", async (target: string) => {
    if (isFirst) {
      isFirst = false;
      assert.equal(await publishGeneration(directory, 1, "successor"), true);
    }
    return readDirectory(target);
  });
  syncBuiltinESMExports();
  t.after(() => {
    listing.mock.restore();
    syncBuiltinESMExports();
  });
  assert.equal(await publishGeneration(directory, 0, "first"), true);
  assert.deepEqual(await readGeneration(directory), { generation: 2, text: "successor" });
});

test("a filesystem without hard links fails loudly and publishes nothing", async (t) => {
  const directory = await createRegister(t);
  const linking = t.mock.method(fsPromises, "link", () =>
    Promise.reject(Object.assign(new Error("not supported"), { code: "ENOTSUP" })),
  );
  syncBuiltinESMExports();
  t.after(() => {
    linking.mock.restore();
    syncBuiltinESMExports();
  });
  await assert.rejects(publishGeneration(directory, 0, "lost"), { code: "ENOTSUP" });
  assert.deepEqual(await readdir(directory), []);
});

test("a register that cannot be listed is an error, not an empty register", async (t) => {
  const directory = await createRegister(t);
  await writeFile(directory, "");
  await assert.rejects(readGeneration(directory), { code: "ENOTDIR" });
  await rm(directory);
  await publishUpTo(directory, 1);
  await chmod(directory, 0o000);
  const [read] = await Promise.allSettled([readGeneration(directory)]);
  await chmod(directory, 0o700);
  if (process.getuid?.() !== 0) assert.equal(read.status, "rejected");
});

test("a publisher killed before it published leaves only a temp file that is cleaned later", async (t) => {
  const directory = await createRegister(t);
  await publishUpTo(directory, 1);
  const abandoned = path.join(directory, "tmp-1-abandoned");
  const recent = path.join(directory, "tmp-1-recent");
  await writeFile(abandoned, "partial");
  await writeFile(recent, "partial");
  assert.deepEqual(await readGeneration(directory), { generation: 1, text: "record 1" });
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1_000);
  await utimes(abandoned, twoHoursAgo, twoHoursAgo);
  assert.equal(await publishGeneration(directory, 1, "record 2"), true);
  assert.deepEqual((await readdir(directory)).sort(), ["gen-1.json", "gen-2.json", "tmp-1-recent"]);
});
