import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { pruneOwnedManagedSessionRestoreSnapshots } from "../extensions/agent-browser/lib/managed-session-snapshots.ts";
import {
  createManagedSessionRestoreKey,
  getManagedRestoreSessionsDirectory,
} from "../extensions/agent-browser/lib/managed-session-storage.ts";

const DAY_MS = 24 * 60 * 60 * 1_000;

async function writeSnapshot(path: string, ageMs: number): Promise<void> {
  await writeFile(path, "{}", { mode: 0o600 });
  const time = new Date(Date.now() - ageMs);
  await utimes(path, time, time);
}

test(
  "owned restore snapshots keep the two newest families and prune only recorded stale ones",
  { skip: process.platform === "win32" },
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "agent-browser-snapshots-")));
    try {
      const home = join(root, "home");
      const project = join(root, "project");
      await mkdir(home, { mode: 0o700 });
      await mkdir(join(project, ".git"), { recursive: true, mode: 0o700 });
      const parentEnv = { HOME: home };
      const restoreKey = createManagedSessionRestoreKey(project);
      const sessions = getManagedRestoreSessionsDirectory(home);
      assert.equal(await pruneOwnedManagedSessionRestoreSnapshots({ cwd: project, parentEnv }), 0);
      const unowned = join(sessions, "piab-r2-unrelated-old.json");
      await writeSnapshot(unowned, 90 * DAY_MS);
      let removed = 0;
      for (const index of [0, 1, 2, 3]) {
        const statePath = join(sessions, `${restoreKey}-${String(index)}.json`);
        await writeSnapshot(statePath, (40 - index) * DAY_MS);
        removed += await pruneOwnedManagedSessionRestoreSnapshots({
          cwd: project,
          parentEnv,
          statePath,
        });
      }
      assert.equal(removed, 2);
      const remaining = (await readdir(sessions)).filter((name) => name.endsWith(".json")).sort();
      assert.deepEqual(
        remaining,
        ["piab-r2-unrelated-old.json", `${restoreKey}-2.json`, `${restoreKey}-3.json`].sort(),
      );
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  },
);
