import { errorMessage } from "@choco-pi/shared/value-guards";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { writeFileAtomicAsync } from "../atomic-write.ts";
import { logSessionStart } from "../sessionstart-logger.ts";
import { installArgs, pmBinary, resolveNodePackageManager } from "../package-manager.ts";
import { safeSpawnAsync } from "../safe-spawn.ts";
import { verifyToolBinary } from "./command-probe.ts";
import { TOOLS_DIR } from "./install-lock.ts";
import { debugLog, installerPlatform } from "./installer-env.ts";
import { NEEDS_POSTINSTALL } from "./managed-npm.ts";
import { nonEmpty } from "../dispatch/utils/falsy-fallback.ts";

const INSTALL_SETTLE_DELAY_MS = 500;
const VERIFY_ATTEMPTS = 3;

interface NpmInstallPlan {
  packageName: string;
  pm: Awaited<ReturnType<typeof resolveNodePackageManager>>;
  pmCommand: string;
  testNpmScript: string | undefined;
  needsScripts: boolean;
}

export async function installNpmTool(
  packageName: string,
  binaryName: string,
): Promise<string | undefined> {
  try {
    return await installNpmPackage(packageName, binaryName);
  } catch (err) {
    logSessionStart(`auto-install npm ${packageName}: exception: ${errorMessage(err)}`);
    return undefined;
  }
}

async function installNpmPackage(
  packageName: string,
  binaryName: string,
): Promise<string | undefined> {
  await fs.mkdir(TOOLS_DIR, { recursive: true });
  await ensureToolsPackageJson();

  const isWindows = installerPlatform() === "win32";
  const plan = await planNpmInstall(packageName);
  const outcome = await runNpmInstallWithPeerRetry(plan);
  if (!outcome.ok) {
    throw new Error(`Failed to install ${packageName}: ${outcome.stderr}`);
  }

  const binBase = path.join(TOOLS_DIR, "node_modules", ".bin", binaryName);
  const binPath = installerPlatform() === "win32" ? `${binBase}.cmd` : binBase;

  if (installerPlatform() !== "win32") {
    await fs.chmod(binPath, 0o750).catch(() => {});
  }

  await delay(INSTALL_SETTLE_DELAY_MS);

  debugLog(`Verifying ${binaryName}...`);
  if (await verifyWithRetries(binaryName, binPath)) return binPath;

  logSessionStart(`auto-install ${packageName}: installed but verification failed, cleaning up`);
  await removeUnverifiedPackage(packageName, binBase, isWindows).catch(() => {});
  return undefined;
}

async function ensureToolsPackageJson(): Promise<void> {
  const packageJsonPath = path.join(TOOLS_DIR, "package.json");
  try {
    await fs.access(packageJsonPath);
  } catch {
    await writeFileAtomicAsync(
      packageJsonPath,
      JSON.stringify({ name: "choco-pi-lsp-tools", version: "1.0.0" }, null, 2),
      { bestEffort: false },
    );
  }
}

async function planNpmInstall(packageName: string): Promise<NpmInstallPlan> {
  const pm = await resolveNodePackageManager(TOOLS_DIR);
  const testNpmScript =
    process.env.CHOCO_PI_LSP_TEST_MODE === "1"
      ? process.env.CHOCO_PI_LSP_TEST_NPM_SCRIPT
      : undefined;
  return {
    packageName,
    pm,
    pmCommand: testNpmScript ? process.execPath : pmBinary(pm),
    testNpmScript,
    needsScripts: NEEDS_POSTINSTALL.has(packageName),
  };
}

async function runNpmInstallAttempt(
  plan: NpmInstallPlan,
  args: string[],
): Promise<{ ok: boolean; stderr: string }> {
  const result = await safeSpawnAsync(
    plan.pmCommand,
    [...(plan.testNpmScript ? [plan.testNpmScript] : []), ...args],
    {
      cwd: TOOLS_DIR,
      timeout: Number(process.env.CHOCO_PI_LSP_INSTALL_TIMEOUT_MS) || 120_000,
      ignoreAmbientSignal: true,
      lifetimeCoupled: true,
    },
  );
  return {
    ok: result.status === 0,
    stderr: result.error?.message ?? result.stderr,
  };
}

async function runNpmInstallWithPeerRetry(
  plan: NpmInstallPlan,
): Promise<{ ok: boolean; stderr: string }> {
  const { pm, packageName } = plan;
  const outcome = await runNpmInstallAttempt(
    plan,
    installArgs(pm, packageName, { ignoreScripts: !plan.needsScripts }),
  );
  const erResolve =
    !outcome.ok && /npm\s+error\s+ERESOLVE|\bERESOLVE\b|could not resolve/i.test(outcome.stderr);
  if (pm !== "npm" || !erResolve) return outcome;

  logSessionStart(`auto-install npm ${packageName}: retry with --legacy-peer-deps after ERESOLVE`);
  return runNpmInstallAttempt(
    plan,
    installArgs(pm, packageName, { ignoreScripts: !plan.needsScripts, legacyPeerDeps: true }),
  );
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function verifyWithRetries(binaryName: string, binPath: string): Promise<boolean> {
  for (let attempt = 1; attempt <= VERIFY_ATTEMPTS; attempt++) {
    if (await verifyToolBinary(binPath)) return true;
    if (attempt >= VERIFY_ATTEMPTS) continue;
    logSessionStart(
      `auto-install verify ${binaryName}: attempt ${attempt} failed, retrying in ${attempt}s`,
    );
    await delay(1000 * attempt);
  }
  return false;
}

async function removeUnverifiedPackage(
  packageName: string,
  binBase: string,
  isWindows: boolean,
): Promise<void> {
  await fs.rm(path.join(TOOLS_DIR, "node_modules", packageName), { recursive: true, force: true });
  await fs.rm(binBase, { force: true });
  if (!isWindows) return;
  await fs.rm(`${binBase}.cmd`, { force: true });
  await fs.rm(`${binBase}.ps1`, { force: true });
}

interface PipCandidate {
  command: string;
  args: string[];
}

function pipCandidatesFor(packageName: string, isWindows: boolean): PipCandidate[] {
  const pipInstall = ["install", "--user", packageName];
  const moduleInstall = ["-m", "pip", ...pipInstall];
  if (isWindows) {
    return [
      { command: "pip", args: pipInstall },
      { command: "py", args: moduleInstall },
      { command: "python", args: moduleInstall },
    ];
  }
  return [
    { command: "pip3", args: pipInstall },
    { command: "pip", args: pipInstall },
    { command: "python3", args: moduleInstall },
    { command: "python", args: moduleInstall },
  ];
}

export async function installPipTool(packageName: string): Promise<string | undefined> {
  try {
    return await installViaPipCandidates(packageName);
  } catch (err) {
    logSessionStart(`auto-install pip ${packageName}: exception: ${errorMessage(err)}`);
    return undefined;
  }
}

async function installViaPipCandidates(packageName: string): Promise<string> {
  const isWindows = process.platform === "win32";
  let lastError = "";
  for (const candidate of pipCandidatesFor(packageName, isWindows)) {
    const pipResult = await safeSpawnAsync(candidate.command, candidate.args, {
      timeout: 120_000,
      ignoreAmbientSignal: true,
      lifetimeCoupled: true,
    });
    if (pipResult.status === 0) {
      await addPipUserScriptsToPath(candidate.command, isWindows);
      return packageName;
    }
    const failure = (pipResult.error?.message ?? pipResult.stderr).trim();
    lastError = `${candidate.command} ${candidate.args.join(" ")}: ${failure}`;
    debugLog(`[pip-fallback] ${lastError}`);
  }

  throw new Error(
    `Failed to install ${packageName}: no usable pip command found (${lastError || "unknown error"})`,
  );
}

function probePipUserBase(command: string, isWindows: boolean): Promise<string> {
  return new Promise<string>((resolve) => {
    let probe: ReturnType<typeof spawn>;
    try {
      probe = spawn(command, ["-m", "site", "--user-base"], {
        stdio: ["ignore", "pipe", "pipe"],
        shell: isWindows,
      });
    } catch {
      resolve("");
      return;
    }
    let stdout = "";
    probe.stdout?.on("data", (data: Buffer | string) => (stdout += data.toString()));
    probe.on("exit", (code) => {
      resolve(code === 0 ? stdout.trim() : "");
    });
    probe.on("error", () => {
      resolve("");
    });
  });
}

async function windowsPythonScriptDirs(userBase: string): Promise<string[]> {
  try {
    const children = await fs.readdir(userBase, { withFileTypes: true });
    return children
      .filter((entry) => entry.isDirectory() && /^python\d+$/i.test(entry.name))
      .map((entry) => path.join(userBase, entry.name, "Scripts"));
  } catch {
    return [];
  }
}

function currentPathValue(): string {
  return nonEmpty(process.env.PATH) ?? nonEmpty(process.env.Path) ?? process.env.path ?? "";
}

async function addPipUserScriptsToPath(command: string, isWindows: boolean): Promise<void> {
  const userBase = await probePipUserBase(command, isWindows);
  if (!userBase) return;

  const candidateScriptDirs = [path.join(userBase, isWindows ? "Scripts" : "bin")];
  if (isWindows) candidateScriptDirs.push(...(await windowsPythonScriptDirs(userBase)));

  const separator = isWindows ? ";" : ":";
  const normalizedPath = currentPathValue()
    .toLowerCase()
    .split(separator)
    .map((p) => p.trim());

  for (const scriptsDir of candidateScriptDirs) {
    try {
      await fs.access(scriptsDir);
    } catch {
      debugLog(`pip user scripts dir not accessible: ${scriptsDir}`);
      continue;
    }
    if (normalizedPath.includes(scriptsDir.toLowerCase())) continue;
    const updatedPath = `${scriptsDir}${separator}${currentPathValue()}`;
    process.env.PATH = updatedPath;
    if (isWindows) process.env.Path = updatedPath;
    debugLog(`Added pip user scripts dir to PATH: ${scriptsDir}`);
  }
}

export async function installGemTool(packageName: string): Promise<string | undefined> {
  try {
    const gemResult = await safeSpawnAsync("gem", ["install", packageName, "--no-document"], {
      timeout: 120_000,
      ignoreAmbientSignal: true,
      lifetimeCoupled: true,
    });
    if (gemResult.status !== 0) {
      const failure = (gemResult.error?.message ?? gemResult.stderr).trim();
      throw new Error(`Failed to install ${packageName} via gem: ${failure}`);
    }
    return packageName;
  } catch (err) {
    logSessionStart(`auto-install gem ${packageName}: exception: ${errorMessage(err)}`);
    return undefined;
  }
}
