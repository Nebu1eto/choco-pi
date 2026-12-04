import { nodeBinDirectory } from "@choco-pi/shared/node-runtime";
import { errorMessage } from "@choco-pi/shared/value-guards";
import fs from "node:fs/promises";
import path from "node:path";
import { isFullyQualified } from "../path-utils.ts";
import { assertInstallAllowed, projectTrustDenialReason } from "../project-trust.ts";
import { logSessionStart } from "../sessionstart-logger.ts";
import { resetSafeSpawnWindowsCommandCache } from "../safe-spawn.ts";
import { nonEmpty } from "../dispatch/utils/falsy-fallback.ts";
import { lastManagedInstallVersion, parsePinnedVersion } from "./command-probe.ts";
import { installArchiveTool } from "./install-archive.ts";
import {
  ensureInFlight,
  installAttempts,
  installFailureReasons,
  lastEnsureResolutionSource,
  noteInstallAttempt,
  noteInstallAttemptIfUnrecorded,
} from "./install-attempts.ts";
import { installGitHubTool } from "./install-github.ts";
import { TOOLS_DIR, acquireInstallLock } from "./install-lock.ts";
import { installMavenTool } from "./install-maven.ts";
import { installGemTool, installNpmTool, installPipTool } from "./install-packages.ts";
import { GITHUB_BIN_DIR } from "./installer-env.ts";
import {
  checkProbeCache,
  markProbeCacheChange,
  readProbeCache,
  resolvedPathCache,
  updateProbeCache,
} from "./probe-cache.ts";
import { TOOLS, type ToolDefinition } from "./tool-catalog.ts";
import { getToolPath, wasLastResolveTransient } from "./tool-resolution.ts";

function finishInstallAttempt(toolId: string, ok: boolean, startedAt: number): boolean {
  logSessionStart(
    `auto-install ${toolId}: ${ok ? "success" : "failed"} (${Date.now() - startedAt}ms)`,
  );
  noteInstallAttempt(
    toolId,
    ok ? "succeeded" : "failed",
    ok ? undefined : (installFailureReasons.get(toolId) ?? "install failed"),
  );
  if (ok) {
    resetSafeSpawnWindowsCommandCache();
  }
  return ok;
}

type StrategyInstaller = (tool: ToolDefinition) => Promise<string | undefined> | undefined;

async function installNpmAndStamp(
  toolId: string,
  packageName: string,
  binaryName: string,
): Promise<string | undefined> {
  const npmPath = await installNpmTool(packageName, binaryName);
  if (npmPath !== undefined) {
    await import("./managed-tool-refresh.ts")
      .then((m) => m.stampManagedToolInstalled(toolId, packageName))
      .catch(() => {});
  }
  return npmPath;
}

const STRATEGY_INSTALLERS = new Map<ToolDefinition["installStrategy"], StrategyInstaller>([
  [
    "npm",
    (tool) =>
      tool.packageName && tool.binaryName
        ? installNpmAndStamp(tool.id, tool.packageName, tool.binaryName)
        : undefined,
  ],
  ["pip", (tool) => (tool.packageName ? installPipTool(tool.packageName) : undefined)],
  ["gem", (tool) => (tool.packageName ? installGemTool(tool.packageName) : undefined)],
  ["github", (tool) => (tool.github ? installGitHubTool(tool) : undefined)],
  ["maven", (tool) => (tool.maven ? installMavenTool(tool) : undefined)],
  ["archive", (tool) => (tool.archive ? installArchiveTool(tool) : undefined)],
]);

const INSTALL_DISABLED_REASON = "installation disabled by CHOCO_PI_LSP_DISABLE_TOOL_INSTALL=1";

export async function installTool(toolId: string): Promise<boolean> {
  if (process.env.CHOCO_PI_LSP_DISABLE_TOOL_INSTALL === "1") {
    installFailureReasons.set(toolId, INSTALL_DISABLED_REASON);
    noteInstallAttempt(toolId, "declined", INSTALL_DISABLED_REASON);
    logSessionStart(`auto-install ${toolId}: refused — CHOCO_PI_LSP_DISABLE_TOOL_INSTALL=1`);
    return false;
  }
  const tool = TOOLS.find((t) => t.id === toolId);
  if (!tool) {
    noteInstallAttempt(toolId, "declined", "unknown tool id");
    logSessionStart(`auto-install ${toolId}: unknown tool id`);
    return false;
  }

  const startedAt = Date.now();
  logSessionStart(
    `auto-install ${tool.id}: start strategy=${tool.installStrategy} package=${tool.packageName ?? "n/a"}`,
  );

  try {
    const installer = STRATEGY_INSTALLERS.get(tool.installStrategy);
    if (!installer) {
      logSessionStart(`auto-install ${tool.id}: unsupported strategy`);
      return false;
    }
    const pendingInstall = installer(tool);
    if (!pendingInstall) return false;
    const installedPath = await pendingInstall;
    return finishInstallAttempt(tool.id, installedPath !== undefined, startedAt);
  } catch (err) {
    logSessionStart(
      `auto-install ${tool.id}: exception ${errorMessage(err)} (${Date.now() - startedAt}ms)`,
    );
    return false;
  }
}

export async function ensureTool(
  toolId: string,
  opts?: EnsureOptions,
): Promise<string | undefined> {
  if (opts?.allowInstall !== false && !assertInstallAllowed(`managed tool ensure: ${toolId}`)) {
    logSessionStart(
      `auto-install ensure ${toolId}: install gated — ${projectTrustDenialReason()}; discovery only`,
    );
    const denialReason = projectTrustDenialReason();
    const discovered = await ensureToolResolved(toolId, {
      ...opts,
      allowInstall: false,
    });
    noteInstallAttempt(toolId, "declined", `project trust: ${denialReason}`);
    return discovered;
  }
  return ensureToolResolved(toolId, opts);
}

type EnsureOptions = { forceReinstall?: boolean; allowInstall?: boolean };

function cacheResolvedPath(toolId: string, result: string | undefined): string | undefined {
  if (result) {
    resolvedPathCache.set(toolId, result);
    void updateProbeCache(toolId, result, wasLastResolveTransient(toolId));
  }
  return result;
}

function installDisabledByEnv(): boolean {
  return process.env.CHOCO_PI_LSP_DISABLE_TOOL_INSTALL === "1";
}

function refuseDisabledInstall(toolId: string, logSuffix: string): void {
  installFailureReasons.set(toolId, INSTALL_DISABLED_REASON);
  noteInstallAttempt(toolId, "declined", INSTALL_DISABLED_REASON);
  logSessionStart(
    `auto-install ensure ${toolId}: refused — CHOCO_PI_LSP_DISABLE_TOOL_INSTALL=1${logSuffix}`,
  );
}

async function forgetProbeCacheEntry(toolId: string): Promise<void> {
  const probeCache = await readProbeCache();
  delete probeCache[toolId];
  markProbeCacheChange(toolId, null);
}

async function reinstallUnderLock(
  toolId: string,
  ensureStartMs: number,
): Promise<string | undefined> {
  const lock = await acquireInstallLock();
  if (!lock.release) {
    noteInstallAttempt(toolId, "skipped", lock.reason ?? "install lock held");
    logSessionStart(`auto-install ensure ${toolId}: ${lock.reason}`);
    return undefined;
  }
  let installed: boolean;
  try {
    installed = await installTool(toolId);
  } finally {
    await lock.release();
  }
  if (!installed) {
    noteInstallAttemptIfUnrecorded(toolId, "failed", "install failed");
    logSessionStart(
      `auto-install ensure ${toolId}: force reinstall failed (${Date.now() - ensureStartMs}ms)`,
    );
    return undefined;
  }

  const result = cacheResolvedPath(toolId, await getToolPath(toolId));
  if (result) {
    logSessionStart(
      `auto-install ensure ${toolId}: force reinstall success at ${result} (${Date.now() - ensureStartMs}ms)`,
    );
  }
  return result;
}

async function forceReinstallTool(
  toolId: string,
  opts: EnsureOptions,
): Promise<string | undefined> {
  const ensureStartMs = Date.now();
  logSessionStart(`auto-install ensure ${toolId}: force reinstall — clearing caches`);

  resolvedPathCache.delete(toolId);
  try {
    await forgetProbeCacheEntry(toolId);
  } catch {}

  if (opts.allowInstall === false) {
    noteInstallAttempt(toolId, "declined", "install disabled by caller");
    logSessionStart(
      `auto-install ensure ${toolId}: force reinstall blocked — install disabled, discovery only (${Date.now() - ensureStartMs}ms)`,
    );
    return cacheResolvedPath(toolId, await getToolPath(toolId));
  }
  if (installDisabledByEnv()) {
    refuseDisabledInstall(toolId, "");
    return undefined;
  }
  return reinstallUnderLock(toolId, ensureStartMs);
}

async function pathStillExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function sessionCachedPath(toolId: string): Promise<string | undefined> {
  const cached = resolvedPathCache.get(toolId);
  if (!cached) return undefined;
  if (!isFullyQualified(cached) || (await pathStillExists(cached))) {
    lastEnsureResolutionSource.set(toolId, "session-cache");
    return cached;
  }
  resolvedPathCache.delete(toolId);
  await forgetProbeCacheEntry(toolId);
  logSessionStart(`auto-install ensure ${toolId}: cached path disappeared; re-probing`);
  return undefined;
}

async function probeCachedPath(toolId: string): Promise<string | undefined> {
  const diskCached = await checkProbeCache(toolId);
  if (!diskCached) return undefined;
  resolvedPathCache.set(toolId, diskCached);
  lastEnsureResolutionSource.set(toolId, "probe-cache");
  logSessionStart(`auto-install ensure ${toolId}: probe cache hit → ${diskCached}`);
  return diskCached;
}

interface PinnedVersionDrift {
  seenVersion: string;
  pinnedVersion: string;
}

function pinnedVersionDrift(toolId: string): PinnedVersionDrift | undefined {
  const tool = TOOLS.find((t) => t.id === toolId);
  const pinnedVersion =
    tool?.installStrategy === "npm" && tool.packageName
      ? parsePinnedVersion(tool.packageName)
      : undefined;
  if (!pinnedVersion) return undefined;
  const seenVersion = lastManagedInstallVersion.get(toolId);
  if (!seenVersion || seenVersion === pinnedVersion) return undefined;
  return { seenVersion, pinnedVersion };
}

async function adoptExistingPath(
  toolId: string,
  existingPath: string,
  opts: EnsureOptions | undefined,
  ensureStartMs: number,
): Promise<string | undefined> {
  const drift = pinnedVersionDrift(toolId);
  if (drift) {
    lastManagedInstallVersion.delete(toolId);
    logSessionStart(
      `auto-install ensure ${toolId}: version drift (installed ${drift.seenVersion} != pinned ${drift.pinnedVersion}) — forcing reinstall (${Date.now() - ensureStartMs}ms)`,
    );
    return ensureTool(toolId, {
      forceReinstall: true,
      allowInstall: opts?.allowInstall,
    });
  }

  resolvedPathCache.set(toolId, existingPath);
  void updateProbeCache(toolId, existingPath, wasLastResolveTransient(toolId));
  lastEnsureResolutionSource.set(toolId, "path");
  logSessionStart(
    `auto-install ensure ${toolId}: already available at ${existingPath} (${Date.now() - ensureStartMs}ms)`,
  );
  return existingPath;
}

async function reportInstalledPath(
  toolId: string,
  ensureStartMs: number,
): Promise<string | undefined> {
  const result = await getToolPath(toolId);
  if (result) {
    resolvedPathCache.set(toolId, result);
    void updateProbeCache(toolId, result, wasLastResolveTransient(toolId));
    logSessionStart(
      `auto-install ensure ${toolId}: success at ${result} (${Date.now() - ensureStartMs}ms)`,
    );
  } else {
    logSessionStart(`auto-install ensure ${toolId}: unavailable (${Date.now() - ensureStartMs}ms)`);
  }
  return result;
}

async function installMissingTool(
  toolId: string,
  ensureStartMs: number,
): Promise<string | undefined> {
  const lock = await acquireInstallLock();
  if (!lock.release) {
    installFailureReasons.set(toolId, lock.reason ?? "install lock failed");
    noteInstallAttempt(toolId, "skipped", lock.reason ?? "install lock held");
    logSessionStart(`auto-install ensure ${toolId}: ${lock.reason}`);
    return undefined;
  }
  let installed: boolean;
  try {
    const installedByPeer = await getToolPath(toolId);
    if (installedByPeer) {
      noteInstallAttempt(toolId, "succeeded", "installed by a concurrent process");
      resolvedPathCache.set(toolId, installedByPeer);
      void updateProbeCache(toolId, installedByPeer, wasLastResolveTransient(toolId));
      return installedByPeer;
    }
    installed = await installTool(toolId);
  } finally {
    await lock.release();
  }
  if (!installed) {
    noteInstallAttemptIfUnrecorded(toolId, "failed", "install failed");
    logSessionStart(`auto-install ensure ${toolId}: unavailable (${Date.now() - ensureStartMs}ms)`);
    return undefined;
  }
  return reportInstalledPath(toolId, ensureStartMs);
}

async function resolveOrInstall(
  toolId: string,
  opts: EnsureOptions | undefined,
  ensureStartMs: number,
): Promise<string | undefined> {
  logSessionStart(`auto-install ensure ${toolId}: start`);

  const existingPath = await getToolPath(toolId);
  if (existingPath) return adoptExistingPath(toolId, existingPath, opts, ensureStartMs);

  if (opts?.allowInstall === false) {
    noteInstallAttempt(toolId, "declined", "install disabled by caller");
    logSessionStart(
      `auto-install ensure ${toolId}: install disabled — discovery only, not found (${Date.now() - ensureStartMs}ms)`,
    );
    return undefined;
  }
  if (installDisabledByEnv()) {
    refuseDisabledInstall(toolId, ` (${Date.now() - ensureStartMs}ms)`);
    return undefined;
  }
  return installMissingTool(toolId, ensureStartMs);
}

async function ensureToolResolved(
  toolId: string,
  opts?: EnsureOptions,
): Promise<string | undefined> {
  installFailureReasons.delete(toolId);
  installAttempts.delete(toolId);
  lastEnsureResolutionSource.delete(toolId);

  if (opts?.forceReinstall) return forceReinstallTool(toolId, opts);

  const cached = await sessionCachedPath(toolId);
  if (cached) return cached;
  const diskCached = await probeCachedPath(toolId);
  if (diskCached) return diskCached;

  const inFlightKey = opts?.allowInstall === false ? `${toolId}:discovery-only` : toolId;
  const inFlight = ensureInFlight.get(inFlightKey);
  if (inFlight) {
    logSessionStart(`auto-install ensure ${toolId}: waiting for in-flight ensure (${inFlightKey})`);
    return inFlight;
  }

  const ensurePromise = resolveOrInstall(toolId, opts, Date.now());
  ensureInFlight.set(inFlightKey, ensurePromise);
  try {
    return await ensurePromise;
  } finally {
    ensureInFlight.delete(inFlightKey);
  }
}

export function getToolEnvironment(): Promise<NodeJS.ProcessEnv> {
  return new Promise((resolve) => {
    resolve(buildToolEnvironment());
  });
}

function buildToolEnvironment(): NodeJS.ProcessEnv {
  const localBin = path.join(TOOLS_DIR, "node_modules", ".bin");
  const currentPath =
    nonEmpty(process.env.PATH) ?? nonEmpty(process.env.Path) ?? process.env.path ?? "";
  const separator = process.platform === "win32" ? ";" : ":";
  const nodeDir = nodeBinDirectory();
  const withNode = nodeDir ? `${nodeDir}${separator}${currentPath}` : currentPath;
  const augmentedPath = `${GITHUB_BIN_DIR}${separator}${localBin}${separator}${withNode}`;

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: augmentedPath,
  };

  if (process.platform === "win32") {
    env.Path = augmentedPath;
  }

  return env;
}

export async function checkAllTools(): Promise<
  Array<{ id: string; name: string; installed: boolean; path?: string }>
> {
  const results = [];
  for (const tool of TOOLS) {
    const path = await getToolPath(tool.id);
    results.push({
      id: tool.id,
      name: tool.name,
      installed: path !== undefined,
      path,
    });
  }
  return results;
}

export function isKnownToolId(toolId: string): boolean {
  return TOOLS.some((tool) => tool.id === toolId);
}

export function getToolInstallStrategy(
  toolId: string,
): ToolDefinition["installStrategy"] | undefined {
  return TOOLS.find((tool) => tool.id === toolId)?.installStrategy;
}
