import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after } from "node:test";

export const hermeticProfileHome = path.join(tmpdir(), `choco-pi-test-profile-${randomUUID()}`);
export const hermeticAgentDir = path.join(hermeticProfileHome, "agent");

process.env.CHOCO_PI_HOME = hermeticProfileHome;
process.env.PI_CODING_AGENT_DIR = hermeticAgentDir;

after(() => rm(hermeticProfileHome, { recursive: true, force: true }));
