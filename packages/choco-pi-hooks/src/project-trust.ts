import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  type ExtensionUIContext,
  getAgentDir,
  getPackageDir,
  parseArgs,
  ProjectTrustStore,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { compile, obj, unknown } from "@earendil-works/pi-schema";
import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import { readGlobalSlot, writeGlobalSlot } from "@choco-pi/shared/symbols";
import type { RootSession } from "./session-identity.ts";

const TRUST_SLOT = Symbol.for("choco-pi-hooks:project-trust");
const runFile = promisify(execFile);

interface TrustMemory {
  readonly choices: Map<string, boolean>;
}

interface TrustScope {
  project?: string;
  directories: string[];
}

export interface HookTrust {
  state: RootSession["projectTrust"];
  reason: string;
  scope?: TrustScope;
}

export interface TrustRequest {
  cwd: string;
  hostTrusted: boolean;
}

const hasChoices = compile(obj({ choices: unknown() }, { open: true })).check;

function isTrustMemory(value: RuntimeValue): value is TrustMemory {
  return hasChoices(value) && value.choices instanceof Map;
}

function trustMemory(): TrustMemory {
  const existing = readGlobalSlot(TRUST_SLOT);
  if (isTrustMemory(existing)) return existing;
  const created: TrustMemory = { choices: new Map() };
  writeGlobalSlot(TRUST_SLOT, created);
  return created;
}

export async function canonicalPath(file: string): Promise<string> {
  try {
    return await realpath(file);
  } catch {
    return path.resolve(file);
  }
}

function trusted(reason: string): HookTrust {
  return { state: "trusted", reason };
}

function untrusted(reason: string): HookTrust {
  return { state: "untrusted", reason };
}

function withoutAgentDir(args: string[]): string[] {
  const index = args.indexOf("--agent-dir");
  const end = args.indexOf("--");
  if (index === -1 || (end !== -1 && end < index)) return args;
  return [...args.slice(0, index), ...withoutAgentDir(args.slice(index + 2))];
}

function approvalFlag(): boolean | undefined {
  return parseArgs(withoutAgentDir(process.argv.slice(2))).projectTrustOverride;
}

async function startedByPi(): Promise<boolean> {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  const [host, script] = await Promise.all([getPackageDir(), entry].map(canonicalPath));
  return host !== undefined && script !== undefined && isInside(path.join(host, "dist"), script);
}

export function startedWithoutApproval(): boolean {
  return approvalFlag() === false;
}

function savedTrust(cwd: string): HookTrust | undefined {
  try {
    const saved = new ProjectTrustStore(getAgentDir()).get(cwd);
    if (saved === null) return undefined;
    return saved ? trusted("saved decision") : untrusted("saved decision");
  } catch {
    return untrusted("Pi's saved trust decisions could not be read");
  }
}

function defaultTrust(cwd: string): HookTrust | undefined {
  const settings = SettingsManager.create(cwd, getAgentDir(), { projectTrusted: false });
  const setting = settings.getDefaultProjectTrust();
  if (setting === "always") return trusted('defaultProjectTrust is "always"');
  if (setting === "never") return untrusted('defaultProjectTrust is "never"');
  return undefined;
}

export async function resolveHookTrust(request: TrustRequest): Promise<HookTrust> {
  const [key, genuineFlag] = await Promise.all([canonicalPath(request.cwd), startedByPi()]);
  const trust = decideHookTrust(request, key, genuineFlag);
  const revoked = trust.state === "trusted" && trustRevoked({ directories: [key] });
  return revoked ? untrusted("an enclosing folder was declined in this process") : trust;
}

function decideHookTrust(request: TrustRequest, key: string, genuineFlag: boolean): HookTrust {
  const { cwd } = request;
  const flag = approvalFlag();
  const choice = trustMemory().choices.get(key);
  if (flag === false) return untrusted("started with --no-approve");
  if (choice !== undefined)
    return choice ? trusted("approved in this process") : untrusted("declined in this process");
  if (!request.hostTrusted) return untrusted("Pi does not trust this project");
  if (flag === true && genuineFlag) return trusted("started with --approve");
  return (
    savedTrust(cwd) ??
    defaultTrust(cwd) ?? { state: "undecided", reason: "no decision about this project's hooks" }
  );
}

export async function rememberSessionTrust(cwd: string, allow: boolean): Promise<void> {
  trustMemory().choices.set(await canonicalPath(cwd), allow);
}

export function saveProjectTrust(cwd: string, allow: boolean): string | undefined {
  try {
    new ProjectTrustStore(getAgentDir()).set(cwd, allow);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export function trustRevoked({ project, directories }: TrustScope): boolean {
  return directories.some(
    (directory) => nearestRefuses(project, directory, null) && isRefused(project, directory),
  );
}

function isInside(directory: string, candidate: string): boolean {
  const relative = path.relative(directory, candidate);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative))
  );
}

async function gitWorktrees(directory: string): Promise<string[]> {
  try {
    const { stdout } = await runFile("git", ["worktree", "list", "--porcelain"], {
      cwd: directory,
    });
    const prefix = "worktree ";
    const lines = stdout.split("\n").filter((line) => line.startsWith(prefix));
    return await Promise.all(lines.map((line) => canonicalPath(line.slice(prefix.length))));
  } catch {
    return [];
  }
}

function innermost(directories: string[], candidate: string): string | undefined {
  return directories
    .filter((directory) => isInside(directory, candidate))
    .sort((left, right) => right.length - left.length)[0];
}

async function projectLocations(
  root: RootSession,
  project: string,
  candidate: string,
): Promise<string[]> {
  const [provided, worktrees] = await Promise.all([
    Promise.all([...root.worktrees].map(canonicalPath)),
    gitWorktrees(root.projectDir),
  ]);
  const checkout = innermost(worktrees, project);
  const worktree = innermost(worktrees, candidate);
  const originals = provided
    .filter((directory) => isInside(directory, candidate))
    .flatMap((directory) =>
      [project, checkout ?? project].map((base) =>
        path.join(base, path.relative(directory, candidate)),
      ),
    );
  if (checkout !== undefined && worktree !== undefined) {
    const original = path.join(checkout, path.relative(worktree, candidate));
    if (isInside(project, original)) originals.push(original);
  }
  if (!originals.length && !isInside(project, candidate)) return [];
  return [candidate, ...(await Promise.all(originals.map(canonicalPath)))];
}

function nearestRefuses(
  project: string | undefined,
  directory: string,
  saved: ReturnType<ProjectTrustStore["getEntry"]>,
): boolean {
  const { choices } = trustMemory();
  let current = directory;
  while (project === undefined || current === project || !isInside(current, project)) {
    const choice = choices.get(current);
    if (choice !== undefined) return !choice;
    if (current === project) return false;
    if (saved && path.relative(saved.path, current) === "") return !saved.decision;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
  return false;
}

function isRefused(project: string | undefined, directory: string): boolean {
  try {
    const saved = new ProjectTrustStore(getAgentDir()).getEntry(directory);
    return nearestRefuses(project, directory, saved);
  } catch {
    return true;
  }
}

export async function resolveSubagentTrust(
  root: RootSession | undefined,
  cwd: string,
): Promise<HookTrust> {
  if (root?.projectTrust !== "trusted")
    return untrusted("the main session does not trust this project");
  const [project, candidate] = await Promise.all([
    canonicalPath(root.projectDir),
    canonicalPath(cwd),
  ]);
  const locations = await projectLocations(root, project, candidate);
  if (root.projectTrust !== "trusted")
    return untrusted("the main session does not trust this project");
  const directories = [candidate, ...locations];
  if (directories.some((directory) => isRefused(project, directory)))
    return untrusted("this folder was declined");
  const scope = { project, directories };
  if (locations.length) return { ...trusted("inherited from the main session"), scope };
  const own = savedTrust(cwd) ?? defaultTrust(cwd);
  return own ? { ...own, scope } : untrusted("outside the main session's project");
}

export async function foreignHookFiles(cwd: string, files: string[]): Promise<string[]> {
  const home = os.homedir();
  const own = new Set(
    await Promise.all(
      [
        path.join(home, ".claude", "settings.json"),
        path.join(home, ".agents", "settings.json"),
        path.join(getAgentDir(), "settings.json"),
      ].map(canonicalPath),
    ),
  );
  const canonical = await Promise.all(files.map(canonicalPath));
  return files
    .filter((_file, index) => !own.has(canonical[index] ?? ""))
    .map((file) => path.relative(cwd, file));
}

function printable(text: string): string {
  return text.replace(/\p{Cc}/gu, "?");
}

export async function askHookTrust(
  ui: ExtensionUIContext,
  cwd: string,
  files: string[],
): Promise<{ allow: boolean; save: boolean }> {
  const save = "Trust this folder";
  const once = "Trust for this session";
  const deny = "Do not trust";
  const answer = await ui.select(
    "Run the hooks in this folder?\n" +
      printable(cwd) +
      "\n\n" +
      files.join("\n") +
      "\n\nHooks run commands on this computer. A saved answer also decides whether Pi loads this folder's other project resources.",
    [save, once, deny],
    { blockedKind: "permission" },
  );
  return { allow: answer === save || answer === once, save: answer === save || answer === deny };
}

export function skippedHooksNotice(files: string[], reason: string): string {
  return (
    "Project hooks are off (" +
    reason +
    "). Skipped: " +
    files.join(", ") +
    '. To allow them, run /hooks trust, start with --approve, or set defaultProjectTrust to "always" in the agent settings.json.'
  );
}
