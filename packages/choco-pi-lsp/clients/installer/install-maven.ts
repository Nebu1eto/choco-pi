import fs from "node:fs/promises";
import path from "node:path";
import { logSessionStart } from "../sessionstart-logger.ts";
import { isCommandAvailable } from "./command-probe.ts";
import { debugLog } from "./installer-env.ts";
import { commitStagedFiles, withStagedFiles } from "./staged-install.ts";
import type { ToolDefinition } from "./tool-catalog.ts";
import { downloadLockedAsset, resolveLockedInstall } from "./tools-lock.ts";

export async function installMavenTool(tool: ToolDefinition): Promise<string | undefined> {
  if (!tool.maven) return undefined;
  const binaryName = tool.binaryName ?? tool.id;
  const isWindows = process.platform === "win32";

  if (!(await isCommandAvailable("java", ["-version"]))) {
    logSessionStart(
      `maven-install ${tool.id}: java not found — a JAR tool can't run without a JRE`,
    );
    return undefined;
  }

  const locked = await resolveLockedInstall(tool);
  if (!locked) return undefined;
  const jarBuffer = await downloadLockedAsset(tool, locked.main);
  const jarName = `${tool.id}.jar`;
  const launcherName = isWindows ? `${binaryName}.bat` : binaryName;
  const launcher = isWindows
    ? `@echo off\r\njava -jar "%~dp0${jarName}" %*\r\n`
    : `#!/bin/sh\nexec java -jar "$(dirname "$0")/${jarName}" "$@"\n`;

  return withStagedFiles(tool.id, async (stagingDir) => {
    await fs.writeFile(path.join(stagingDir, jarName), jarBuffer);
    await fs.writeFile(path.join(stagingDir, launcherName), launcher, { mode: 0o750 });
    const launcherPath = await commitStagedFiles(tool, locked, stagingDir, {
      main: launcherName,
      support: [jarName],
    });
    logSessionStart(
      `maven-install ${tool.id}: installed ${locked.version} → ${launcherPath} (${jarBuffer.length} bytes)`,
    );
    debugLog(`[maven] installed ${tool.name} → ${launcherPath}`);
    return launcherPath;
  });
}
