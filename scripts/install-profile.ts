import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { resolvePiLauncher, writeProfileMarker } from "../profile/extensions/lib/profile-marker.ts";
import { PI_SDK_REQUIREMENT, isSupportedPiVersion } from "../profile/extensions/lib/pi-target.ts";
import {
  DEFAULT_PROFILE_ENABLED_MODELS,
  DEFAULT_PROFILE_EXTENSIONS,
  DEFAULT_PROFILE_MODEL_THINKING_LEVELS,
  DEFAULT_PROFILE_PACKAGE_NAMES,
  DEFAULT_PROFILE_PACKAGES,
  MIGRATED_SIDECARS,
  PRE_RECORD_BUNDLED_PACKAGE_NAMES,
  PROFILE_LINKS,
  PROFILE_SEEDS,
  RETIRED_PROFILE_FILES,
  RETIRED_PROFILE_PACKAGES,
} from "./install-profile/constants.ts";
import {
  classifyLink,
  installLink,
  removeRetiredProfileFiles,
  type InstallLinkResult,
} from "./install-profile/fs-linking.ts";
import {
  installSectionSeed,
  prepareSectionSeeds,
  type InstallSeedResult,
} from "./install-profile/section-seeds.ts";
import {
  buildGlobalSettings,
  confirmedForeignCheckouts,
  previouslyOfferedPackageNames,
  readJson,
  readProfileSettings,
  retiredPackageEntries,
  supersededPackageNames,
  installerOwnedSettingKeys,
  packageSource,
  writeOwnedSettings,
} from "./install-profile/settings-merge.ts";
import {
  migrateBackgroundCompactionSidecar,
  type SidecarMigrationResult,
} from "./install-profile/sidecar-migration.ts";

export {
  buildGlobalSettings,
  DEFAULT_PROFILE_ENABLED_MODELS,
  DEFAULT_PROFILE_EXTENSIONS,
  DEFAULT_PROFILE_MODEL_THINKING_LEVELS,
  DEFAULT_PROFILE_PACKAGE_NAMES,
  DEFAULT_PROFILE_PACKAGES,
  MIGRATED_SIDECARS,
  migrateBackgroundCompactionSidecar,
  PRE_RECORD_BUNDLED_PACKAGE_NAMES,
  PROFILE_LINKS,
  PROFILE_SEEDS,
  RETIRED_PROFILE_FILES,
  RETIRED_PROFILE_PACKAGES,
  type InstallLinkResult,
  type InstallSeedResult,
  type SidecarMigrationResult,
};

export type InstallProfileOptions = {
  root?: string;
  agentDir?: string;
  backup?: boolean;
  piLauncher?: string;
  defaultEnabledModels?: readonly string[];
};

const SCRIPT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

type ProfileProject = Awaited<ReturnType<typeof readProfileSettings>>;
type ExistingSettings = Awaited<ReturnType<typeof readJson>>;
type ResolvedPiLauncher = Awaited<ReturnType<typeof resolvePiLauncher>>;

function newlyOfferedPackages(
  root: string,
  project: ProfileProject,
  existingSettings: ExistingSettings,
  offeredPackageNames: ReadonlySet<string>,
): string[] {
  const bundledDir = path.join(root, "packages");
  const existingPackages = (existingSettings.packages ?? []).map(packageSource);
  return project.packages
    .map(packageSource)
    .filter(
      (spec) =>
        path.dirname(spec) === bundledDir &&
        !offeredPackageNames.has(path.basename(spec)) &&
        !existingPackages.includes(spec),
    );
}

async function assertNoLinkConflicts(
  root: string,
  agentDir: string,
  links: typeof PROFILE_LINKS,
): Promise<void> {
  for (const [sourceRelative, targetRelative] of links) {
    const target = path.resolve(agentDir, targetRelative);
    if ((await classifyLink(root, sourceRelative, target)) === "conflict") {
      throw new Error(`${target} already exists; rerun with --backup to preserve and replace it`);
    }
  }
}

function piLauncherWarning(pi: ResolvedPiLauncher): string | undefined {
  if (pi.launcher !== null && pi.version !== null && isSupportedPiVersion(pi.version))
    return undefined;
  return `No compatible Pi ${PI_SDK_REQUIREMENT} launcher: ${pi.launcher ?? "none found"} (${pi.version ?? "unavailable"}). Set --pi-launcher or CHOCO_PI_LAUNCHER.`;
}

export async function installProfile({
  root = SCRIPT_ROOT,
  agentDir = process.env.PI_CODING_AGENT_DIR ?? path.join(homedir(), ".pi", "agent"),
  backup = false,
  piLauncher,
  defaultEnabledModels = DEFAULT_PROFILE_ENABLED_MODELS,
}: InstallProfileOptions = {}) {
  const settingsPath = path.join(agentDir, "settings.json");
  const existingSettings = await readJson(settingsPath, {});
  const offeredPackageNames = await previouslyOfferedPackageNames(agentDir);
  const project = await readProfileSettings(
    root,
    existingSettings,
    defaultEnabledModels,
    offeredPackageNames,
  );
  const addedPackages = newlyOfferedPackages(root, project, existingSettings, offeredPackageNames);
  const links = [...PROFILE_LINKS];
  if (!backup) await assertNoLinkConflicts(root, agentDir, links);
  const sectionSeeds = await prepareSectionSeeds(root);

  const results = [];
  for (const [sourceRelative, targetRelative] of links) {
    results.push(
      await installLink(root, sourceRelative, path.resolve(agentDir, targetRelative), backup),
    );
  }
  const superseded = await supersededPackageNames(root, project);
  const foreignCheckouts = await confirmedForeignCheckouts(existingSettings, root);
  let retiredPackages: string[] = [];
  await writeOwnedSettings(agentDir, installerOwnedSettingKeys(project), (current) => {
    retiredPackages = retiredPackageEntries(current.packages ?? [], root);
    return buildGlobalSettings(project, current, root, superseded, foreignCheckouts);
  });
  const warnings: string[] = [];
  const seeds: InstallSeedResult[] = [];
  for (const seed of sectionSeeds) {
    seeds.push(await installSectionSeed(root, agentDir, seed, warnings));
  }
  const pi = await resolvePiLauncher(piLauncher);
  const markerPath = await writeProfileMarker(agentDir, root, pi, [
    ...DEFAULT_PROFILE_PACKAGE_NAMES,
    ...RETIRED_PROFILE_PACKAGES,
  ]);
  const migrations = [await migrateBackgroundCompactionSidecar(agentDir, warnings)];
  const removed = await removeRetiredProfileFiles(agentDir, warnings);
  const launcherWarning = piLauncherWarning(pi);
  if (launcherWarning !== undefined) warnings.push(launcherWarning);
  return {
    agentDir,
    settingsPath,
    markerPath,
    warnings,
    links: results,
    seeds,
    migrations,
    addedPackages,
    retiredPackages,
    removed,
  };
}

function parseArgs(args: string[]) {
  const options: InstallProfileOptions = { backup: false };
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === "--backup") options.backup = true;
    else if (argument === "--agent-dir" && args[index + 1])
      options.agentDir = path.resolve(args[++index]);
    else if (argument === "--pi-launcher" && args[index + 1])
      options.piLauncher = path.resolve(args[++index]);
    else throw new Error(`unknown or incomplete argument: ${argument}`);
  }
  return options;
}

async function isMainModule(entry: string | undefined): Promise<boolean> {
  if (!entry) return false;
  const modulePath = fileURLToPath(import.meta.url);
  const resolved = path.resolve(entry);
  try {
    return (await realpath(resolved)) === (await realpath(modulePath));
  } catch {
    return resolved === modulePath;
  }
}

if (await isMainModule(process.argv[1])) {
  try {
    const result = await installProfile(parseArgs(process.argv.slice(2)));
    for (const link of result.links) {
      const suffix = link.backup ? ` (backup: ${link.backup})` : "";
      console.log(`${link.action}: ${link.target}${suffix}`);
    }
    for (const seed of result.seeds) {
      console.log(`${seed.action}: ${seed.target}`);
    }
    console.log(`updated: ${result.settingsPath}`);
    for (const spec of result.addedPackages) console.log(`added package: ${spec}`);
    for (const spec of result.retiredPackages) console.log(`removed retired package: ${spec}`);
    console.log(`updated: ${result.markerPath}`);
    for (const migration of result.migrations) {
      console.log(`${migration.action}: ${migration.target}`);
    }
    for (const target of result.removed) console.log(`removed: ${target}`);
    for (const warning of result.warnings) console.warn(`warning: ${warning}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
