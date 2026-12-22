import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { isProjectExecutionAllowed } from "../project-trust.ts";
import { isCommandAvailable, verifyToolBinary } from "./command-probe.ts";
import { TOOLS_DIR } from "./install-lock.ts";
import { installerPlatform } from "./installer-env.ts";
import { TOOLS, type ToolDefinition } from "./tool-catalog.ts";
import {
  findGitHubToolPath,
  findNpmGlobalToolPath,
  findPipUserToolPath,
  getArchiveTreeBundlePath,
  getToolPath,
} from "./tool-resolution.ts";
import { nonEmpty } from "../dispatch/utils/falsy-fallback.ts";

export type ToolSource =
  | "global-path"
  | "npm-global"
  | "pip-user"
  | "choco-pi-lsp-auto"
  | "github-release"
  | "maven-jar"
  | "archive-dist"
  | "npx-fallback"
  | "not-installed";

export interface ToolStatus {
  id: string;
  name: string;
  installed: boolean;
  source: ToolSource;
  path?: string;
  version?: string;
  strategy: ToolDefinition["installStrategy"];
}

interface ToolLocation {
  source: ToolSource;
  path: string;
}

function markInstalled(status: ToolStatus, location: ToolLocation): void {
  status.installed = true;
  status.source = location.source;
  status.path = location.path;
}

function readCommandVersion(command: string): Promise<string> {
  if (!isProjectExecutionAllowed()) return Promise.resolve("");

  return new Promise<string>((resolve) => {
    let proc: ReturnType<typeof spawn>;
    try {
      proc = spawn(command, ["--version"], {
        stdio: ["ignore", "pipe", "pipe"],
        shell: process.platform === "win32",
        timeout: 5000,
      });
    } catch {
      resolve("");
      return;
    }
    let out = "";
    proc.stdout?.on("data", (d) => (out += d));
    proc.stderr?.on("data", (d) => (out += d));
    proc.on("exit", () => {
      resolve(out.trim().split("\n")[0]?.slice(0, 30) || "");
    });
    proc.on("error", () => {
      resolve("");
    });
  });
}

function releaseSource(strategy: ToolDefinition["installStrategy"]): ToolSource {
  if (strategy === "maven") return "maven-jar";
  if (strategy === "archive") return "archive-dist";
  return "github-release";
}

async function locateAutoInstalled(tool: ToolDefinition): Promise<ToolLocation | undefined> {
  const localBase = path.join(
    TOOLS_DIR,
    "node_modules",
    ".bin",
    nonEmpty(tool.binaryName) ?? tool.id,
  );
  const localPath = installerPlatform() === "win32" ? `${localBase}.cmd` : localBase;
  try {
    await fs.access(localPath);
    if (await verifyToolBinary(localPath)) {
      return { source: "choco-pi-lsp-auto", path: localPath };
    }
  } catch {}
  return undefined;
}

async function locateInstalledTool(tool: ToolDefinition): Promise<ToolLocation | undefined> {
  const binaryName = nonEmpty(tool.binaryName) ?? tool.id;
  if (tool.installStrategy === "npm") {
    const npmPath = await findNpmGlobalToolPath(binaryName);
    if (npmPath) return { source: "npm-global", path: npmPath };
  }
  if (tool.installStrategy === "pip") {
    const pipPath = await findPipUserToolPath(binaryName);
    if (pipPath) return { source: "pip-user", path: pipPath };
  }
  if (
    tool.installStrategy === "github" ||
    tool.installStrategy === "maven" ||
    tool.installStrategy === "archive"
  ) {
    const githubPath = await findGitHubToolPath(binaryName);
    if (githubPath) return { source: releaseSource(tool.installStrategy), path: githubPath };
  }
  return locateAutoInstalled(tool);
}

async function resolveToolStatus(tool: ToolDefinition): Promise<ToolStatus> {
  const status: ToolStatus = {
    id: tool.id,
    name: tool.name,
    installed: false,
    source: "not-installed",
    strategy: tool.installStrategy,
  };

  if (tool.installStrategy === "archive" && !tool.archive?.launcher) {
    const bundleDir = await getArchiveTreeBundlePath(tool);
    if (bundleDir) markInstalled(status, { source: "archive-dist", path: bundleDir });
    return status;
  }

  if (await isCommandAvailable(tool.checkCommand, tool.checkArgs)) {
    markInstalled(status, { source: "global-path", path: tool.checkCommand });
    status.version = (await readCommandVersion(tool.checkCommand)) || undefined;
    return status;
  }

  const location = await locateInstalledTool(tool);
  if (location) {
    markInstalled(status, location);
  } else if (tool.installStrategy === "npm") {
    status.source = "npx-fallback";
  }
  return status;
}

export async function getAllToolStatuses(): Promise<ToolStatus[]> {
  const statuses: ToolStatus[] = [];
  for (const tool of TOOLS) {
    statuses.push(await resolveToolStatus(tool));
  }
  return statuses;
}

export async function isToolInstalled(toolId: string): Promise<boolean> {
  return (await getToolPath(toolId)) !== undefined;
}
