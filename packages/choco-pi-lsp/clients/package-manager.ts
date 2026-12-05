import { manifestStringField, parsePackageManifest } from "./package-manifest.ts";
import * as fs from "node:fs";
import { readFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  type AvailabilityLatch,
  classifyProbeFailure,
  createAvailabilityLatch,
  isTransientDecision,
  logAvailabilityDecision,
  startHostStallSampler,
} from "./dispatch/runners/utils/availability-policy.ts";
import { safeSpawnAsync } from "./safe-spawn.ts";
import { pathExists } from "./path-exists.ts";

type ExecArgsResultContract = { command: string; args: string[] };

export type NodePackageManager = "npm" | "pnpm" | "yarn" | "bun";

const PREFERENCE: readonly NodePackageManager[] = ["npm", "pnpm", "yarn", "bun"];

function onWindows(): boolean {
  return process.platform === "win32";
}

function isNodePackageManager(value: string): value is NodePackageManager {
  return value === "npm" || value === "pnpm" || value === "yarn" || value === "bun";
}

const LOCKFILE_MANAGERS: readonly (readonly [string, NodePackageManager])[] = [
  ["bun.lockb", "bun"],
  ["bun.lock", "bun"],
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["package-lock.json", "npm"],
];

export async function detectNodePackageManager(
  targetPath: string,
): Promise<NodePackageManager | undefined> {
  const present = await Promise.all(
    LOCKFILE_MANAGERS.map(([lockfile]) => pathExists(path.join(targetPath, lockfile))),
  );
  const lockfileManager = LOCKFILE_MANAGERS.find((_, index) => present[index]);
  return lockfileManager ? lockfileManager[1] : readPackageManagerField(targetPath);
}

async function readPackageManagerField(
  targetPath: string,
): Promise<NodePackageManager | undefined> {
  try {
    const pkgPath = path.join(targetPath, "package.json");
    if (!(await pathExists(pkgPath))) return undefined;

    const pkg = parsePackageManifest(await readFile(pkgPath, "utf-8"));
    const packageManager = manifestStringField(pkg, "packageManager");
    if (packageManager === undefined) return undefined;
    const name = packageManager.split("@")[0].trim().toLowerCase();
    return isNodePackageManager(name) ? name : undefined;
  } catch {
    return undefined;
  }
}

const PROBE_TIMEOUT_MS = 5_000;

const availabilityLatches = new Map<NodePackageManager, AvailabilityLatch>();
const inFlightProbes = new Map<NodePackageManager, Promise<boolean>>();

function getLatch(pm: NodePackageManager): AvailabilityLatch {
  let latch = availabilityLatches.get(pm);
  if (!latch) {
    latch = createAvailabilityLatch();
    availabilityLatches.set(pm, latch);
  }
  return latch;
}

async function probeAvailability(pm: NodePackageManager): Promise<boolean> {
  const latch = getLatch(pm);
  const startedAt = Date.now();
  const finder = onWindows() ? "where" : "which";
  const sampler = startHostStallSampler();
  let result: Awaited<ReturnType<typeof safeSpawnAsync>>;
  let hostStallMs: number;
  try {
    result = await safeSpawnAsync(finder, [pm], { timeout: PROBE_TIMEOUT_MS });
  } finally {
    hostStallMs = sampler.stop();
  }
  const elapsedMs = Date.now() - startedAt;

  if (result.status === 0 && !result.error) {
    latch.noteAvailable();
    logAvailabilityDecision({
      tool: pm,
      verdict: "available",
      outcome: "success",
      cause: "ok",
      elapsedMs,
      latched: true,
      hostStallMs,
      budgetMs: PROBE_TIMEOUT_MS,
    });
    return true;
  }

  const { outcome, cause, evidence } = classifyProbeFailure(result, {
    hostStallMs,
    unclassifiedFailureOutcome: "missing",
  });
  const retryAfterMs = latch.noteUnavailable(outcome, cause);
  logAvailabilityDecision({
    tool: pm,
    verdict: "unavailable",
    outcome,
    cause,
    elapsedMs,
    latched: outcome !== "transient",
    hostStallMs,
    ...(retryAfterMs > 0 && { retryAfterMs }),
    budgetMs: PROBE_TIMEOUT_MS,
    classifiedBy: "probe",
    evidence,
  });
  return false;
}

function isAvailable(pm: NodePackageManager, onTransient?: () => void): Promise<boolean> {
  const latch = getLatch(pm);

  const reportIfTransient = (result: boolean): boolean => {
    if (!result && isTransientDecision({ outcome: latch.getOutcome() })) {
      onTransient?.();
    }
    return result;
  };

  const memo = latch.read();
  if (memo !== null) return Promise.resolve(reportIfTransient(memo));

  const inFlight = inFlightProbes.get(pm);
  if (inFlight) return inFlight.then(reportIfTransient);

  const probe: Promise<boolean> = probeAvailability(pm).finally(() => {
    if (inFlightProbes.get(pm) === probe) inFlightProbes.delete(pm);
  });
  inFlightProbes.set(pm, probe);
  return probe.then(reportIfTransient);
}

export function _resetPackageManagerCache(): void {
  availabilityLatches.clear();
  inFlightProbes.clear();
}

export async function resolveNodePackageManager(
  cwd: string = process.cwd(),
): Promise<NodePackageManager> {
  const declared = await detectNodePackageManager(cwd);
  if (declared && (await isAvailable(declared))) {
    return declared;
  }
  for (const pm of PREFERENCE) {
    if (await isAvailable(pm)) return pm;
  }
  return "npm";
}

export function pmBinary(pm: NodePackageManager): string {
  if (!onWindows()) return pm;
  return pm === "bun" ? "bun.exe" : `${pm}.cmd`;
}

export function runScriptArgs(script: string): string[] {
  return ["run", script];
}

export function formatRunScript(pm: NodePackageManager, script: string): string {
  return `${pm} run ${script}`;
}

export interface InstallOptions {
  ignoreScripts?: boolean;
  legacyPeerDeps?: boolean;
}

export function installArgs(
  pm: NodePackageManager,
  pkg: string,
  options: InstallOptions = {},
): string[] {
  const args = [pm === "npm" ? "install" : "add"];
  if (options.ignoreScripts) args.push("--ignore-scripts");
  if (options.legacyPeerDeps && pm === "npm") args.push("--legacy-peer-deps");
  args.push(pkg);
  return args;
}

export function updateArgs(
  pm: NodePackageManager,
  pkg: string,
  options: Pick<InstallOptions, "ignoreScripts"> = {},
): string[] {
  const args = [pm === "yarn" ? "upgrade" : "update"];
  if (options.ignoreScripts) args.push("--ignore-scripts");
  args.push(pkg);
  return args;
}

export function globalInstallArgs(pm: NodePackageManager, pkg: string): string[] {
  switch (pm) {
    case "yarn":
      return ["global", "add", pkg];
    case "npm":
      return ["install", "-g", pkg];
    case "bun":
    case "pnpm":
    default:
      return ["add", "-g", pkg];
  }
}

export function execArgs(
  pm: NodePackageManager,
  pkg: string,
  args: string[] = [],
): ExecArgsResultContract {
  switch (pm) {
    case "bun":
      return { command: pmBinary("bun"), args: ["x", pkg, ...args] };
    case "pnpm":
      return { command: pmBinary("pnpm"), args: ["dlx", pkg, ...args] };
    case "yarn":
      return { command: pmBinary("yarn"), args: ["dlx", pkg, ...args] };
    case "npm":
    default:
      return {
        command: onWindows() ? "npx.cmd" : "npx",
        args: ["--no", pkg, ...args],
      };
  }
}

async function globalBinDirsFor(pm: NodePackageManager): Promise<string[]> {
  if (pm === "bun") {
    const base = (process.env.BUN_INSTALL ?? "") || path.join(os.homedir(), ".bun");
    return [path.join(base, "bin")];
  }

  const res = await safeSpawnAsync(pmBinary(pm), globalBinQuery(pm), { timeout: 5000 });
  if (res.status !== 0 || res.error) return [];
  const out = res.stdout.trim();
  if (!out) return [];

  if (pm === "npm") {
    return [onWindows() ? out : path.join(out, "bin")];
  }
  return [out];
}

function globalBinQuery(pm: NodePackageManager): string[] {
  if (pm === "npm") return ["config", "get", "prefix"];
  return pm === "pnpm" ? ["bin", "-g"] : ["global", "bin"];
}

async function existingBinaryIn(
  binDir: string,
  candidates: readonly string[],
): Promise<string | undefined> {
  for (const name of candidates) {
    const full = path.join(binDir, name);
    if (await pathExists(full)) return full;
  }
  return undefined;
}

export async function allAvailableGlobalBinDirs(onTransient?: () => void): Promise<string[]> {
  const dirs: string[] = [];
  const seen = new Set<string>();
  for (const pm of PREFERENCE) {
    if (!(await isAvailable(pm, onTransient))) continue;
    for (const dir of await globalBinDirsFor(pm)) {
      const normalized = path.resolve(dir);
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      dirs.push(normalized);
    }
  }
  return dirs;
}

export async function findGlobalBinary(
  command: string,
  windowsExt = ".cmd",
): Promise<string | undefined> {
  const candidates = onWindows()
    ? [`${command}${windowsExt}`, `${command}.exe`, command]
    : [command];
  try {
    for (const binDir of await allAvailableGlobalBinDirs()) {
      const found = await existingBinaryIn(binDir, candidates);
      if (found) return found;
    }
  } catch {}
  return undefined;
}

export function findLocalBinUpwards(
  tool: string,
  startDir: string,
  windowsExt = ".cmd",
): string | undefined {
  const names = onWindows() ? [`${tool}${windowsExt}`, tool] : [tool];
  let dir = path.resolve(startDir);
  const root = path.parse(dir).root;
  while (true) {
    for (const name of names) {
      const full = path.join(dir, "node_modules", ".bin", name);
      if (fs.existsSync(full)) return full;
    }
    if (dir === root) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

export async function findLocalBinUpwardsAsync(
  tool: string,
  startDir: string,
  windowsExt = ".cmd",
): Promise<string | undefined> {
  const names = onWindows() ? [`${tool}${windowsExt}`, tool] : [tool];
  let dir = path.resolve(startDir);
  const root = path.parse(dir).root;
  for (;;) {
    const found = await existingBinaryIn(path.join(dir, "node_modules", ".bin"), names);
    if (found) return found;
    const parent = path.dirname(dir);
    if (dir === root || parent === dir) return undefined;
    dir = parent;
  }
}

export async function findNodeToolBinary(
  tool: string,
  cwd: string,
  windowsExt = ".cmd",
): Promise<string | undefined> {
  return (
    (await findLocalBinUpwardsAsync(tool, cwd, windowsExt)) ??
    (await findGlobalBinary(tool, windowsExt))
  );
}
