import { mkdtemp } from "node:fs/promises";
import path from "node:path";
import { linkSharedHostCache, PROFILE_ROOT_ENV, profileHomeEnv } from "../../scripts/test.ts";

const profileRoot = process.env[PROFILE_ROOT_ENV];

if (
  profileRoot !== undefined &&
  profileRoot !== "" &&
  process.env.NODE_TEST_CONTEXT !== undefined
) {
  Reflect.deleteProperty(process.env, PROFILE_ROOT_ENV);
  const home = await mkdtemp(path.join(profileRoot, "file-"));
  const profileEnv = profileHomeEnv(home);
  await linkSharedHostCache(profileRoot, profileEnv.PI_CODING_AGENT_DIR);
  Object.assign(process.env, profileEnv);
}
