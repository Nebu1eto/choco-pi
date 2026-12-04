import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

const PROFILE_AGENTS = join(import.meta.dirname, "..", "..", "..", "..", "profile", "agents");

export async function useProfileAgents(t: TestContext): Promise<string> {
  const agentDir = await mkdtemp(join(tmpdir(), "choco-pi-subagents-agent-dir-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(agentDir, { recursive: true, force: true });
  });
  await cp(PROFILE_AGENTS, join(agentDir, "agents"), { recursive: true });
  return agentDir;
}
