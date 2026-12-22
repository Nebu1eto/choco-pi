import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll } from "vitest";
import { createProfileHome, LIVE_STATE_VARIABLES } from "../../../../scripts/test.ts";

const home = await mkdtemp(path.join(tmpdir(), "synthetic-vitest-profile-"));
const profileEnv = await createProfileHome(home);
for (const name of LIVE_STATE_VARIABLES) Reflect.deleteProperty(process.env, name);
Object.assign(process.env, profileEnv);

afterAll(async () => {
  await rm(home, { recursive: true, force: true });
});
