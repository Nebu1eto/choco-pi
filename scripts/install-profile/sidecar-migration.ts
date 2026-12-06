import { lstat, readFile } from "node:fs/promises";
import { compile, obj, opt, unknown } from "@earendil-works/pi-schema";
import { readChocoPiSectionResult } from "@choco-pi/shared/agent-settings";
import { parseJsonValue, type JsonData } from "@choco-pi/shared/json";
import { errorCode, errorMessage } from "@choco-pi/shared/value-guards";

import { readAnthropicCompactionMode } from "../../packages/choco-pi-compaction/src/anthropic/mode.ts";
import { readXaiCompactionMode } from "../../packages/choco-pi-compaction/src/xai/mode.ts";
import {
  deriveBackgroundLanes,
  globalBackgroundSettingsPath,
  SidecarRefusedError,
  writeGlobalBackgroundSettings,
} from "../../packages/choco-pi-compaction/src/background/settings.ts";
import {
  CODEX_SETTINGS_SECTION,
  getCodexConversionConfigPath,
} from "../../packages/choco-pi-codex/src/adapter/activation/config-store.ts";
import { sectionSeedTarget } from "./section-seeds.ts";

export type SidecarMigrationResult = {
  target: string;
  action: "migrated" | "unchanged" | "absent" | "skipped";
};

const CodexCompactionSchema = obj(
  {
    compaction: opt(obj({ responsesCompaction: opt(unknown()) }, { open: true })),
  },
  { open: true },
);
const isCodexCompaction = compile(CodexCompactionSchema).check;

async function readCodexResponsesCompaction(agentDir: string): Promise<boolean> {
  const section = await readChocoPiSectionResult(agentDir, CODEX_SETTINGS_SECTION);
  if (section.kind === "invalid") throw new Error(section.diagnostic);
  if (section.kind === "ok") {
    if (!isCodexCompaction(section.value)) {
      throw new Error(
        `${sectionSeedTarget(agentDir, CODEX_SETTINGS_SECTION)} is not a codex config object`,
      );
    }
    return section.value.compaction?.responsesCompaction === true;
  }
  const target = getCodexConversionConfigPath(agentDir);
  let contents: string;
  try {
    contents = await readFile(target, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
  let parsed: JsonData;
  try {
    parsed = parseJsonValue(contents);
  } catch (error) {
    throw new Error(`${target} does not contain valid JSON`, { cause: error });
  }
  if (!isCodexCompaction(parsed)) {
    throw new Error(`${target} is not a codex config object`);
  }
  return parsed.compaction?.responsesCompaction === true;
}

export async function migrateBackgroundCompactionSidecar(
  agentDir: string,
  warnings: string[],
): Promise<SidecarMigrationResult> {
  const target = globalBackgroundSettingsPath(agentDir);
  if (!(await sidecarPresent(target))) return { target, action: "absent" };
  let openaiServerSide: boolean;
  try {
    openaiServerSide = await readCodexResponsesCompaction(agentDir);
  } catch (error) {
    warnings.push(`${target} was not migrated: ${errorMessage(error)}`);
    return { target, action: "skipped" };
  }
  const anthropicServerSide = (await readAnthropicCompactionMode(agentDir)) === "server-side";
  const xaiServerSide = (await readXaiCompactionMode(agentDir)) === "server-side";
  const lanes = deriveBackgroundLanes({
    openaiServerSide,
    anthropicServerSide,
    xaiServerSide,
  });
  try {
    const changed = await writeGlobalBackgroundSettings(agentDir, {
      lanes,
      onlyIfExists: true,
    });
    const moved = !(await sidecarPresent(target));
    return { target, action: changed || moved ? "migrated" : "unchanged" };
  } catch (error) {
    if (!(error instanceof SidecarRefusedError)) throw error;
    warnings.push(error.message);
    return { target, action: "skipped" };
  }
}

async function sidecarPresent(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
}
