import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import {
  agentSettingsPath,
  readChocoPiSectionResult,
  type SettingsValue,
} from "../src/agent-settings.ts";

export type AgentDirFixture = {
  readonly root: string;
  readonly agentDir: string;
  readonly settingsPath: string;
};

export async function createAgentDir(context: TestContext): Promise<AgentDirFixture> {
  const root = await mkdtemp(path.join(tmpdir(), "choco-pi-agent-settings-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const agentDir = path.join(root, "agent");
  await mkdir(agentDir, { recursive: true });
  return { root, agentDir, settingsPath: agentSettingsPath(agentDir) };
}

export async function readSection(
  agentDir: string,
  section: string,
): Promise<SettingsValue | undefined> {
  const read = await readChocoPiSectionResult(agentDir, section);
  return read.kind === "ok" ? read.value : undefined;
}
