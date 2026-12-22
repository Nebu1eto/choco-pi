import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { HookGroup, HookSource, HooksConfiguration, SettingsWithHooks } from "./types.ts";

export interface LoadHooksOptions {
  cwd: string;
  /** Whether settings files inside `cwd` may contribute hooks, HTTP allowlists or `disableAllHooks`. */
  projectTrusted: boolean;
  userSettingsPath?: string;
  managedSettingsPaths?: string[];
  extraSources?: HookSource[];
  runtimeDisableAllHooks?: boolean;
}

export interface LoadedHookSources {
  sources: HookSource[];
  disabled: boolean;
  /** Settings files inside `cwd` that configure hooks, whether or not they were allowed to contribute. */
  projectFiles: string[];
}

interface SettingsFile {
  file: string;
  kind: HookSource["kind"];
}

interface SettingsCandidate extends SettingsFile {
  settings: SettingsWithHooks | undefined;
}

function defaultSettingsCandidates(cwd: string): SettingsFile[] {
  const home = os.homedir();
  const piAgentDir = process.env.PI_CODING_AGENT_DIR ?? path.join(home, ".pi", "agent");
  return [
    { file: path.join(home, ".claude", "settings.json"), kind: "user" },
    { file: path.join(cwd, ".claude", "settings.json"), kind: "project" },
    { file: path.join(cwd, ".claude", "settings.local.json"), kind: "local" },
    { file: path.join(home, ".agents", "settings.json"), kind: "user" },
    { file: path.join(cwd, ".agents", "settings.json"), kind: "project" },
    { file: path.join(cwd, ".agents", "settings.local.json"), kind: "local" },
    { file: path.join(piAgentDir, "settings.json"), kind: "user" },
    { file: path.join(cwd, ".pi", "settings.json"), kind: "project" },
    { file: path.join(cwd, ".pi", "settings.local.json"), kind: "local" },
  ];
}

function defaultManagedSettingsPaths(): string[] {
  if (process.platform === "darwin")
    return ["/Library/Application Support/ClaudeCode/managed-settings.json"];
  if (process.platform === "win32") {
    const programData = process.env.ProgramData;
    return programData ? [path.join(programData, "ClaudeCode", "managed-settings.json")] : [];
  }
  return ["/etc/claude-code/managed-settings.json"];
}

function readSettings(file: string): SettingsWithHooks | undefined {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!(parsed instanceof Object) || Array.isArray(parsed)) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function source(
  id: string,
  kind: HookSource["kind"],
  settings: SettingsWithHooks | undefined,
): HookSource | undefined {
  if (
    !settings ||
    (!settings.hooks &&
      settings.allowedHttpHookUrls === undefined &&
      settings.httpHookAllowedEnvVars === undefined)
  )
    return undefined;
  return {
    id,
    kind,
    hooks: settings.hooks ?? {},
    allowedHttpHookUrls: settings.allowedHttpHookUrls,
    httpHookAllowedEnvVars: settings.httpHookAllowedEnvVars,
  };
}

function isProjectKind(kind: HookSource["kind"]): boolean {
  return kind === "project" || kind === "local";
}

function withoutRepeatedUserFiles(files: SettingsFile[]): SettingsFile[] {
  const userFiles = new Set(
    files.filter(({ kind }) => kind === "user").map(({ file }) => path.resolve(file)),
  );
  return files.filter(({ file, kind }) => kind === "user" || !userFiles.has(path.resolve(file)));
}

function configuresHooks({ settings }: SettingsCandidate): boolean {
  if (!settings) return false;
  return (
    Object.keys(settings.hooks ?? {}).length > 0 ||
    settings.disableAllHooks !== undefined ||
    settings.allowedHttpHookUrls !== undefined ||
    settings.httpHookAllowedEnvVars !== undefined
  );
}

export function loadHookSources(options: LoadHooksOptions): LoadedHookSources {
  const files: SettingsFile[] = options.userSettingsPath
    ? [
        { file: options.userSettingsPath, kind: "user" },
        { file: path.join(options.cwd, ".claude", "settings.json"), kind: "project" },
        { file: path.join(options.cwd, ".claude", "settings.local.json"), kind: "local" },
      ]
    : defaultSettingsCandidates(options.cwd);
  const found = withoutRepeatedUserFiles(files).map((item) => ({
    ...item,
    settings: readSettings(item.file),
  }));
  const projectFiles = found
    .filter((item) => isProjectKind(item.kind) && configuresHooks(item))
    .map((item) => item.file);
  const candidates = options.projectTrusted
    ? found
    : found.filter((item) => !isProjectKind(item.kind));
  const managed = (options.managedSettingsPaths ?? defaultManagedSettingsPaths()).map((file) => ({
    file,
    settings: readSettings(file),
  }));
  const ordinaryDisabled = candidates.reduce<boolean>(
    (value, item) => item.settings?.disableAllHooks ?? value,
    false,
  );
  const managedDisabled = managed.reduce<boolean | undefined>(
    (value, item) => item.settings?.disableAllHooks ?? value,
    undefined,
  );
  const disabled = options.runtimeDisableAllHooks ?? managedDisabled ?? ordinaryDisabled;
  const managedSources = managed
    .map((item) => source(item.file, "managed", item.settings))
    .filter((item): item is HookSource => item !== undefined);
  if (disabled) return { sources: managedSources, disabled: true, projectFiles };
  const sources = [
    ...managedSources,
    ...candidates.map((candidate) => source(candidate.file, candidate.kind, candidate.settings)),
    ...(options.extraSources ?? []),
  ].filter((item): item is HookSource => item !== undefined);
  return { sources, disabled: false, projectFiles };
}

export function mergeHooks(sources: HookSource[]): HooksConfiguration {
  const merged: Record<string, HookGroup[]> = {};
  for (const sourceItem of sources) {
    for (const [event, groups] of Object.entries(sourceItem.hooks)) {
      merged[event] = [...(merged[event] ?? []), ...(groups ?? [])];
    }
  }
  return merged;
}
