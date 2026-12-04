import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";

const isolatedRoot = await mkdtemp(join(tmpdir(), "choco-pi-compaction-agent-"));
process.env.PI_CODING_AGENT_DIR = join(isolatedRoot, "agent");
process.env.CHOCO_PI_HOME = join(isolatedRoot, "home");
after(() => rm(isolatedRoot, { recursive: true, force: true }));
