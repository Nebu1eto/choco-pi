import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  type ExtensionUIContext,
  getAgentDir,
  hasTrustRequiringProjectResources,
  ProjectTrustStore,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { compile, obj, unknown } from "@earendil-works/pi-schema";
import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import { readGlobalSlot, writeGlobalSlot } from "@choco-pi/shared/symbols";
import type { RootSession } from "./session-identity.ts";

const TRUST_SLOT = Symbol.for("choco-pi-hooks:project-trust");
const FRESH_HOST_DECISIONS = new Set(["new", "resume", "fork"]);
const runFile = promisify(execFile);

interface TrustMemory {
  readonly choices: Map<string, boolean>;
  readonly hostDecisions: Map<string, boolean>;
}

export interface HookTrust {
  state: RootSession["projectTrust"];
  reason: string;
}

export interface TrustRequest {
  cwd: string;
  hostTrusted: boolean;
  startReason: string | undefined;
}

const hasTrustMaps = compile(
  obj({ choices: unknown(), hostDecisions: unknown() }, { open: true }),
).check;

function isTrustMemory(value: RuntimeValue): value is TrustMemory {
  return hasTrustMaps(value) && value.choices instanceof Map && value.hostDecisions instanceof Map;
}

function trustMemory(): TrustMemory {
  const existing = readGlobalSlot(TRUST_SLOT);
  if (isTrustMemory(existing)) return existing;
  const created: TrustMemory = { choices: new Map(), hostDecisions: new Map() };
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

function approvalFlag(): boolean | undefined {
  const flag = process.argv
    .slice(2)
    .findLast((argument) => ["--approve", "-a", "--no-approve", "-na"].includes(argument));
  return flag === undefined ? undefined : flag === "--approve" || flag === "-a";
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

function recordHostDecision(key: string, request: TrustRequest, memory: TrustMemory): void {
  const { startReason } = request;
  const firstSession = memory.hostDecisions.size === 0 && startReason !== "reload";
  if (!request.hostTrusted) memory.hostDecisions.set(key, false);
  else if (startReason !== undefined && (firstSession || FRESH_HOST_DECISIONS.has(startReason)))
    memory.hostDecisions.set(key, hasTrustRequiringProjectResources(request.cwd));
}

export async function resolveHookTrust(request: TrustRequest): Promise<HookTrust> {
  const { cwd } = request;
  const key = await canonicalPath(cwd);
  const memory = trustMemory();
  const flag = approvalFlag();
  const choice = memory.choices.get(key);
  recordHostDecision(key, request, memory);
  if (flag === false) return untrusted("started with --no-approve");
  if (choice !== undefined)
    return choice ? trusted("approved in this process") : untrusted("declined in this process");
  if (!request.hostTrusted) return untrusted("Pi does not trust this project");
  if (flag === true) return trusted("started with --approve");
  const saved = savedTrust(cwd);
  if (saved) return saved;
  if (memory.hostDecisions.get(key) === true) return trusted("approved when Pi started");
  return defaultTrust(cwd) ?? { state: "undecided", reason: "no trust decision" };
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

export function trustRevoked(key: string): boolean {
  return trustMemory().choices.get(key) === false;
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

async function belongsToProject(root: RootSession, cwd: string): Promise<boolean> {
  const candidate = await canonicalPath(cwd);
  const project = await canonicalPath(root.projectDir);
  const provided = await Promise.all([...root.worktrees].map(canonicalPath));
  if ([project, ...provided].some((directory) => isInside(directory, candidate))) return true;
  const worktrees = await gitWorktrees(root.projectDir);
  const checkout = worktrees
    .filter((worktree) => isInside(worktree, project))
    .sort((left, right) => right.length - left.length)[0];
  if (checkout === undefined) return false;
  const subdirectory = path.relative(checkout, project);
  return worktrees.some((worktree) => isInside(path.join(worktree, subdirectory), candidate));
}

export async function resolveSubagentTrust(
  root: RootSession | undefined,
  cwd: string,
): Promise<HookTrust> {
  if (root?.projectTrust !== "trusted")
    return untrusted("the main session does not trust this project");
  if (await belongsToProject(root, cwd)) return trusted("inherited from the main session");
  const own = savedTrust(cwd) ?? defaultTrust(cwd);
  return own ?? untrusted("outside the main session's project");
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
