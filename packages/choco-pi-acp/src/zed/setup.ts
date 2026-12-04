import type { Stats } from "node:fs";
import { copyFile, lstat, mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { homedir, platform } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { standaloneHome } from "@choco-pi/shared/pi-paths";
import {
  type BoundaryRecord,
  type BoundaryValue,
  errorCode,
  errorMessage,
  isBoundaryArray,
  isBoundaryRecord,
  isString,
} from "../boundary.ts";

const AGENT_NAME = "choco-pi";
const EMBEDDED_CONTEXT_ENV = "PI_ACP_ENABLE_EMBEDDED_CONTEXT";

type Output = (line: string) => void;

export interface ZedSetupDependencies {
  adapterPath?: string;
  commandPath?: string;
  environment?: NodeJS.ProcessEnv;
  homeDirectory?: string;
  output?: Output;
  platform?: NodeJS.Platform;
  settingsPath?: string;
  tasksPath?: string;
}

type ParsedSetupArguments = Readonly<{
  action: "setup" | "doctor" | "remove" | undefined;
  apply: boolean;
  dryRun: boolean;
  replace: boolean;
  zedConfigDirectory: string | undefined;
}>;

interface PropertyRange {
  keyStart: number;
  valueStart: number;
  valueEnd: number;
  commaStart?: number;
}

interface ObjectRange {
  start: number;
  end: number;
  properties: ReadonlyMap<string, PropertyRange>;
}

const TASK_LABELS = [
  "Choco Pi: Sync Focused Context",
  "Choco Pi: Sync Focused Context (No Selection)",
  "Choco Pi: Sync Saved File Context",
  "Choco Pi: List Live Sessions",
  "Choco Pi: Select Context Target",
  "Choco Pi: Open Terminal Thread",
] as const;

type ZedTask = BoundaryRecord;

interface UpdateResult {
  changed: boolean;
  conflict: boolean;
  source: string;
}

interface RemoveResult {
  changed: boolean;
  source: string;
}

export function detectZedSettingsPath(
  options: {
    environment?: NodeJS.ProcessEnv;
    homeDirectory?: string;
    platform?: NodeJS.Platform;
  } = {},
): string {
  const currentPlatform = options.platform ?? platform();
  const home = options.homeDirectory ?? homedir();
  if (currentPlatform === "darwin") {
    return join(home, ".config", "zed", "settings.json");
  }
  if (currentPlatform === "linux") {
    const configHome = options.environment?.XDG_CONFIG_HOME;
    return join(
      configHome && isAbsolute(configHome) ? configHome : join(home, ".config"),
      "zed",
      "settings.json",
    );
  }
  throw new Error(`Unsupported platform for Zed setup: ${currentPlatform}`);
}

type SetupAction = NonNullable<ParsedSetupArguments["action"]>;

type SetupOptions = {
  apply: boolean;
  dryRun: boolean;
  replace: boolean;
  zedConfigDirectory: string | undefined;
};

const SETUP_FLAGS: ReadonlyMap<string, "apply" | "dryRun" | "replace"> = new Map([
  ["--apply", "apply"],
  ["--dry-run", "dryRun"],
  ["--replace", "replace"],
]);

function isSetupAction(value: string | undefined): value is SetupAction {
  return value === "setup" || value === "doctor" || value === "remove";
}

function zedConfigDirectoryOperand(value: string | undefined): string {
  if (value === undefined || value.startsWith("--")) {
    throw new Error("--zed-config-dir requires a directory path");
  }
  return value;
}

function parseSetupOptions(argv: readonly string[]): SetupOptions {
  const options: SetupOptions = {
    apply: false,
    dryRun: false,
    replace: false,
    zedConfigDirectory: undefined,
  };
  for (let index = 1; index < argv.length; index += 1) {
    const argument = argv[index];
    const flag = SETUP_FLAGS.get(argument);
    if (flag) {
      options[flag] = true;
      continue;
    }
    if (argument !== "--zed-config-dir") throw new Error(`Unknown option: ${argument}`);
    options.zedConfigDirectory = zedConfigDirectoryOperand(argv[index + 1]);
    index += 1;
  }
  return options;
}

function assertActionOptions(action: SetupAction, options: SetupOptions): void {
  if (action === "doctor" && (options.apply || options.dryRun || options.replace)) {
    throw new Error("doctor does not accept mutation options");
  }
  if (action !== "doctor" && options.apply === options.dryRun) {
    throw new Error(`${action} requires exactly one of --dry-run or --apply`);
  }
}

function parseArguments(argv: readonly string[]): ParsedSetupArguments {
  const action = argv[0];
  if (!isSetupAction(action)) {
    return {
      action: undefined,
      apply: false,
      dryRun: false,
      replace: false,
      zedConfigDirectory: undefined,
    };
  }
  const options = parseSetupOptions(argv);
  assertActionOptions(action, options);
  return { action, ...options };
}

type ConfigPathSubject = "config directory" | "settings.json" | "tasks.json";

async function inspectConfigPath(
  path: string,
  subject: ConfigPathSubject,
): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (failure) {
    if (errorCode(failure) === "ENOENT") return undefined;
    throw new Error(`--zed-config-dir could not inspect the ${subject}`);
  }
}

async function canonicalConfigPath(path: string, subject: ConfigPathSubject): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    throw new Error(`--zed-config-dir could not resolve the ${subject}`);
  }
}

function isStrictlyInside(parent: string, candidate: string): boolean {
  const pathFromParent = relative(parent, candidate);
  return (
    pathFromParent !== "" &&
    pathFromParent !== ".." &&
    !pathFromParent.startsWith(`..${sep}`) &&
    !isAbsolute(pathFromParent)
  );
}

function requestedConfigDirectory(value: string): string {
  if (value.trim() === "" || value.includes("\0")) {
    throw new Error("--zed-config-dir requires a valid directory path");
  }
  const directory = resolve(value);
  if (dirname(directory) === directory) {
    throw new Error("--zed-config-dir cannot target a filesystem root");
  }
  return directory;
}

async function assertCreatableConfigDirectory(directory: string): Promise<void> {
  let ancestor = dirname(directory);
  let ancestorStatus = await inspectConfigPath(ancestor, "config directory");
  while (!ancestorStatus && dirname(ancestor) !== ancestor) {
    ancestor = dirname(ancestor);
    ancestorStatus = await inspectConfigPath(ancestor, "config directory");
  }
  if (!ancestorStatus || !ancestorStatus.isDirectory()) {
    throw new Error("--zed-config-dir requires an accessible directory path");
  }
  if ((await canonicalConfigPath(ancestor, "config directory")) !== ancestor) {
    throw new Error("--zed-config-dir path must not traverse symbolic links");
  }
}

async function rejectSymbolicLinkDirectory(directory: string): Promise<never> {
  const target = await canonicalConfigPath(directory, "config directory");
  let targetStatus: Stats;
  try {
    targetStatus = await lstat(target);
  } catch {
    throw new Error("--zed-config-dir could not inspect the config directory target");
  }
  if (!targetStatus.isDirectory()) {
    throw new Error(
      "--zed-config-dir must target a directory, not a symbolic link to a non-directory",
    );
  }
  throw new Error("--zed-config-dir must not target a symbolic link");
}

async function assertContainedConfigFile(
  directory: string,
  canonicalDirectory: string,
  file: "settings.json" | "tasks.json",
): Promise<void> {
  const candidate = join(directory, file);
  const candidateStatus = await inspectConfigPath(candidate, file);
  if (!candidateStatus) return;
  const canonicalCandidate = await canonicalConfigPath(candidate, file);
  if (!isStrictlyInside(canonicalDirectory, canonicalCandidate)) {
    throw new Error(`--zed-config-dir ${file} must not resolve outside the config directory`);
  }
  if (candidateStatus.isSymbolicLink()) {
    throw new Error(`--zed-config-dir ${file} must be a regular file, not a symbolic link`);
  }
  if (!candidateStatus.isFile()) {
    throw new Error(`--zed-config-dir ${file} must be a regular file`);
  }
}

async function resolveZedConfigDirectory(value: string): Promise<string> {
  const directory = requestedConfigDirectory(value);
  const directoryStatus = await inspectConfigPath(directory, "config directory");
  if (!directoryStatus) {
    await assertCreatableConfigDirectory(directory);
    return directory;
  }
  if (directoryStatus.isSymbolicLink()) await rejectSymbolicLinkDirectory(directory);
  if (!directoryStatus.isDirectory()) {
    throw new Error("--zed-config-dir must target a directory");
  }

  const canonicalDirectory = await canonicalConfigPath(directory, "config directory");
  if (canonicalDirectory !== directory) {
    throw new Error("--zed-config-dir path must not traverse symbolic links");
  }
  await assertContainedConfigFile(directory, canonicalDirectory, "settings.json");
  await assertContainedConfigFile(directory, canonicalDirectory, "tasks.json");
  return directory;
}

function skipTrivia(source: string, from: number): number {
  let index = from;
  while (index < source.length) {
    if (/\s/u.test(source[index] ?? "")) {
      index += 1;
      continue;
    }
    if (source.startsWith("//", index)) {
      const newline = source.indexOf("\n", index + 2);
      return newline < 0 ? source.length : skipTrivia(source, newline + 1);
    }
    if (source.startsWith("/*", index)) {
      const end = source.indexOf("*/", index + 2);
      if (end < 0) throw new Error("Unterminated JSONC comment");
      index = end + 2;
      continue;
    }
    break;
  }
  return index;
}

function scanString(source: string, from: number): number {
  let index = from + 1;
  while (index < source.length) {
    if (source[index] === "\\") index += 2;
    else if (source[index] === '"') return index + 1;
    else index += 1;
  }
  throw new Error("Unterminated JSONC string");
}

function skipJsoncComment(source: string, index: number): number | undefined {
  if (source.startsWith("//", index)) {
    const newline = source.indexOf("\n", index + 2);
    return newline < 0 ? source.length : newline + 1;
  }
  if (!source.startsWith("/*", index)) return undefined;
  const end = source.indexOf("*/", index + 2);
  if (end < 0) throw new Error("Unterminated JSONC comment");
  return end + 2;
}

function scanContainer(source: string, start: number, opening: "{" | "["): number {
  const closing = opening === "{" ? "}" : "]";
  let depth = 1;
  let index = start + 1;
  while (index < source.length) {
    if (source[index] === '"') {
      index = scanString(source, index);
      continue;
    }
    const afterComment = skipJsoncComment(source, index);
    if (afterComment !== undefined) {
      index = afterComment;
      continue;
    }
    if (source[index] === opening) depth += 1;
    if (source[index] === closing) {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
    index += 1;
  }
  throw new Error("Unterminated JSONC value");
}

function scanValue(source: string, from: number): number {
  const start = skipTrivia(source, from);
  const opening = source[start];
  if (opening === '"') return scanString(source, start);
  if (opening === "{" || opening === "[") return scanContainer(source, start, opening);
  let index = start;
  while (index < source.length && !",}]".includes(source[index] ?? "")) index += 1;
  return index;
}

function scanObject(source: string, from = 0): ObjectRange {
  const start = skipTrivia(source, from);
  if (source[start] !== "{") throw new Error("Zed settings must contain a JSON object");
  const properties = new Map<string, PropertyRange>();
  let index = start + 1;
  while (true) {
    index = skipTrivia(source, index);
    if (source[index] === "}") return { start, end: index, properties };
    if (source[index] !== '"') throw new Error("Zed settings property names must be quoted");
    const keyStart = index;
    const keyEnd = scanString(source, index);
    const key = parseJsonText(source.slice(keyStart, keyEnd), "Zed settings property name");
    if (!isString(key)) throw new Error("Zed settings property names must be strings");
    index = skipTrivia(source, keyEnd);
    if (source[index] !== ":") throw new Error(`Missing colon after ${key}`);
    const valueStart = skipTrivia(source, index + 1);
    const valueEnd = scanValue(source, valueStart);
    index = skipTrivia(source, valueEnd);
    let commaStart: number | undefined;
    if (source[index] === ",") {
      commaStart = index;
      index += 1;
    } else if (source[index] !== "}") {
      throw new Error(`Missing comma after ${key}`);
    }
    properties.set(key, { keyStart, valueStart, valueEnd, commaStart });
  }
}

function stripJsonComments(source: string): string {
  let result = "";
  let index = 0;
  while (index < source.length) {
    if (source[index] === '"') {
      const end = scanString(source, index);
      result += source.slice(index, end);
      index = end;
    } else if (source.startsWith("//", index)) {
      const newline = source.indexOf("\n", index + 2);
      const end = newline < 0 ? source.length : newline;
      result += " ".repeat(end - index);
      index = end;
    } else if (source.startsWith("/*", index)) {
      const end = source.indexOf("*/", index + 2);
      if (end < 0) throw new Error("Unterminated JSONC comment");
      result += source.slice(index, end + 2).replace(/[^\r\n]/gu, " ");
      index = end + 2;
    } else {
      result += source[index];
      index += 1;
    }
  }
  return result.replace(/,\s*([}\]])/gu, "$1");
}

function parseJsonText(text: string, what: string): BoundaryValue {
  try {
    const value: unknown = JSON.parse(text);
    return value;
  } catch (cause) {
    throw new Error(`${what} is not valid JSON: ${errorMessage(cause)}`);
  }
}

export function parseZedSettings(source: string): BoundaryRecord {
  const parsed = parseJsonText(stripJsonComments(source), "Zed settings");
  if (!isBoundaryRecord(parsed)) {
    throw new Error("Zed settings must contain a JSON object");
  }
  return parsed;
}

export function parseZedTasks(source: string): ZedTask[] {
  const parsed = parseJsonText(stripJsonComments(source), "Zed tasks");
  if (!isBoundaryArray(parsed)) {
    throw new Error("Zed tasks must contain a JSON array of task objects");
  }
  const tasks: ZedTask[] = [];
  for (const task of parsed) {
    if (!isBoundaryRecord(task)) {
      throw new Error("Zed tasks must contain a JSON array of task objects");
    }
    tasks.push(task);
  }
  return tasks;
}

function lineIndent(source: string, index: number): string {
  const lineStart = source.lastIndexOf("\n", index - 1) + 1;
  return /^\s*/u.exec(source.slice(lineStart, index))?.[0] ?? "";
}

function indentSerialized(value: BoundaryValue, indent: string): string {
  return JSON.stringify(value, null, 2).replaceAll("\n", `\n${indent}`);
}

function addObjectProperty(
  source: string,
  object: ObjectRange,
  key: string,
  value: BoundaryValue,
): string {
  const closingIndent = lineIndent(source, object.end);
  const propertyIndent = `${closingIndent}  `;
  const serialized = `${JSON.stringify(key)}: ${indentSerialized(value, propertyIndent)}`;
  const properties = [...object.properties.values()];
  if (properties.length === 0) {
    return `${source.slice(0, object.end)}\n${propertyIndent}${serialized}\n${closingIndent}${source.slice(object.end)}`;
  }
  const last = properties.at(-1);
  if (!last) throw new Error("Could not inspect Zed settings");
  const comma = last.commaStart === undefined ? "," : "";
  return `${source.slice(0, last.valueEnd)}${comma}${source.slice(last.valueEnd, object.end)}\n${propertyIndent}${serialized}\n${closingIndent}${source.slice(object.end)}`;
}

function replaceRange(source: string, range: PropertyRange, value: BoundaryValue): string {
  const indent = lineIndent(source, range.keyStart);
  return `${source.slice(0, range.valueStart)}${indentSerialized(value, indent)}${source.slice(range.valueEnd)}`;
}

function removeProperty(source: string, object: ObjectRange, range: PropertyRange): string {
  if (range.commaStart !== undefined) {
    return source.slice(0, range.keyStart) + source.slice(range.commaStart + 1);
  }
  const preceding = [...object.properties.values()]
    .filter((candidate) => candidate.keyStart < range.keyStart)
    .at(-1);
  const start = preceding?.commaStart ?? range.keyStart;
  return source.slice(0, start) + source.slice(range.valueEnd);
}

type ZedLaunch =
  | Readonly<{ kind: "legacy"; commandPath: string; adapterPath: string }>
  | Readonly<{ kind: "standalone"; launcherPath: string; nodePath: string; adapterPath: string }>;

function zedLaunch(
  environment: NodeJS.ProcessEnv,
  commandPath: string,
  adapterPath: string,
): ZedLaunch {
  if (standaloneHome(environment) === undefined) {
    return { kind: "legacy", commandPath, adapterPath };
  }
  const launcher = environment.CHOCO_PI_LAUNCHER;
  if (launcher === undefined || !isAbsolute(launcher)) {
    throw new Error(
      "Standalone mode (CHOCO_PI_STANDALONE=1) needs an absolute CHOCO_PI_LAUNCHER; run this through `choco-pi self acp zed ...`",
    );
  }
  return { kind: "standalone", launcherPath: launcher, nodePath: commandPath, adapterPath };
}

function desiredAgent(launch: ZedLaunch) {
  if (launch.kind === "standalone") {
    return {
      type: "custom",
      command: launch.launcherPath,
      args: ["self", "acp"],
      env: { [EMBEDDED_CONTEXT_ENV]: "true" },
    };
  }
  return {
    type: "custom",
    command: launch.commandPath,
    args: [launch.adapterPath],
    env: { [EMBEDDED_CONTEXT_ENV]: "true" },
  };
}

function editorContextCliPath(adapterPath: string): string {
  const adapterPackage = dirname(dirname(adapterPath));
  return resolve(dirname(adapterPackage), "choco-pi-editor-context", "src", "cli.ts");
}

const ZED_WORKTREE_ROOT = "$ZED_WORKTREE_ROOT";
const PUBLISH_FILE_ARGS = ["--cwd", ZED_WORKTREE_ROOT, "--path", "$ZED_FILE"] as const;
const PUBLISH_CURSOR_ARGS = ["--line", "$ZED_ROW", "--column", "$ZED_COLUMN"] as const;
const PUBLISH_SYMBOL_ARGS = ["--language", "$ZED_LANGUAGE", "--symbol", "$ZED_SYMBOL"] as const;

type ContextTaskInvocation = { command: string; cliPrefix: string[] };

type PublishTaskSpec = {
  label: string;
  description: string;
  args: readonly string[];
  env: BoundaryRecord;
  save: "none" | "current";
  reveal?: "never";
};

function contextTaskInvocation(launch: ZedLaunch): ContextTaskInvocation {
  const contextCliPath = editorContextCliPath(launch.adapterPath);
  if (launch.kind === "standalone") {
    return {
      command: launch.launcherPath,
      cliPrefix: ["self", "exec", launch.nodePath, contextCliPath],
    };
  }
  return { command: launch.commandPath, cliPrefix: [contextCliPath] };
}

function publishTask(invocation: ContextTaskInvocation, spec: PublishTaskSpec): ZedTask {
  const task: ZedTask = {
    label: spec.label,
    description: spec.description,
    command: invocation.command,
    args: [...invocation.cliPrefix, "publish", ...spec.args],
    env: spec.env,
    cwd: ZED_WORKTREE_ROOT,
    save: spec.save,
  };
  if (spec.reveal !== undefined) task.reveal = spec.reveal;
  task.show_command = false;
  task.show_summary = false;
  return task;
}

function listSessionsArgs(invocation: ContextTaskInvocation): string[] {
  return [...invocation.cliPrefix, "list", "--cwd", ZED_WORKTREE_ROOT];
}

function desiredTasks(launch: ZedLaunch): ZedTask[] {
  const invocation = contextTaskInvocation(launch);
  return [
    publishTask(invocation, {
      label: TASK_LABELS[0],
      description:
        "Requires a text editor with a selection focused before opening the Task picker.",
      args: [
        ...PUBLISH_FILE_ARGS,
        ...PUBLISH_CURSOR_ARGS,
        ...PUBLISH_SYMBOL_ARGS,
        "--selection-env",
        "CHOCO_PI_ZED_SELECTION",
      ],
      env: { CHOCO_PI_ZED_SELECTION: "$ZED_SELECTED_TEXT" },
      save: "none",
    }),
    publishTask(invocation, {
      label: TASK_LABELS[1],
      description:
        "Requires a text editor focused before opening the Task picker; selection text is excluded.",
      args: [
        ...PUBLISH_FILE_ARGS,
        ...PUBLISH_CURSOR_ARGS,
        ...PUBLISH_SYMBOL_ARGS,
        "--no-selection-text",
      ],
      env: {},
      save: "none",
    }),
    publishTask(invocation, {
      label: TASK_LABELS[2],
      description: "Requires a text editor focused before opening the Task picker.",
      args: [...PUBLISH_FILE_ARGS, ...PUBLISH_SYMBOL_ARGS],
      env: {},
      save: "current",
      reveal: "never",
    }),
    {
      label: TASK_LABELS[3],
      command: invocation.command,
      args: listSessionsArgs(invocation),
      env: {},
      cwd: ZED_WORKTREE_ROOT,
    },
    {
      label: TASK_LABELS[4],
      description:
        "Run Choco Pi: List Live Sessions, then run the printed select command in Zed's terminal.",
      command: invocation.command,
      args: listSessionsArgs(invocation),
      env: {},
      cwd: ZED_WORKTREE_ROOT,
    },
    {
      label: TASK_LABELS[5],
      command: launch.kind === "standalone" ? launch.launcherPath : "pi",
      args: [],
      env: {},
      cwd: ZED_WORKTREE_ROOT,
      save: "none",
    },
  ];
}

type DesiredAgent = ReturnType<typeof desiredAgent>;

function sameValue(left: BoundaryValue, right: BoundaryValue): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function updateAgent(source: string, desired: DesiredAgent, replace: boolean): UpdateResult {
  const settings = parseZedSettings(source);
  const root = scanObject(source);
  const serversValue = settings.agent_servers;
  const serversProperty = root.properties.get("agent_servers");
  if (serversValue === undefined || serversProperty === undefined) {
    return {
      changed: true,
      conflict: false,
      source: addObjectProperty(source, root, "agent_servers", { [AGENT_NAME]: desired }),
    };
  }
  if (!isBoundaryRecord(serversValue)) {
    return replace
      ? {
          changed: true,
          conflict: false,
          source: replaceRange(source, serversProperty, { [AGENT_NAME]: desired }),
        }
      : { changed: false, conflict: true, source };
  }
  const existing = serversValue[AGENT_NAME];
  if (existing !== undefined && sameValue(existing, desired))
    return { changed: false, conflict: false, source };
  if (existing !== undefined && !replace) return { changed: false, conflict: true, source };
  const serversObject = scanObject(source, serversProperty.valueStart);
  const agentProperty = serversObject.properties.get(AGENT_NAME);
  return agentProperty
    ? { changed: true, conflict: false, source: replaceRange(source, agentProperty, desired) }
    : {
        changed: true,
        conflict: false,
        source: addObjectProperty(source, serversObject, AGENT_NAME, desired),
      };
}

function removeAgent(source: string): RemoveResult {
  const settings = parseZedSettings(source);
  if (!isBoundaryRecord(settings.agent_servers)) {
    return { changed: false, source };
  }
  const root = scanObject(source);
  const serversProperty = root.properties.get("agent_servers");
  if (!serversProperty) return { changed: false, source };
  const serversObject = scanObject(source, serversProperty.valueStart);
  const agentProperty = serversObject.properties.get(AGENT_NAME);
  return agentProperty
    ? { changed: true, source: removeProperty(source, serversObject, agentProperty) }
    : { changed: false, source };
}

function serializeTasks(tasks: readonly ZedTask[]): string {
  return `${JSON.stringify(tasks, null, 2)}\n`;
}

function conflictingTaskLabels(
  current: readonly ZedTask[],
  desiredByLabel: ReadonlyMap<string, ZedTask>,
): Set<string> {
  const conflicts = new Set<string>();
  const seen = new Set<string>();
  for (const task of current) {
    if (!isString(task.label) || !desiredByLabel.has(task.label)) continue;
    const expected = desiredByLabel.get(task.label);
    if (seen.has(task.label) || !sameValue(task, expected)) conflicts.add(task.label);
    seen.add(task.label);
  }
  return conflicts;
}

function mergeDesiredTasks(
  current: readonly ZedTask[],
  desired: readonly ZedTask[],
  desiredByLabel: ReadonlyMap<string, ZedTask>,
): ZedTask[] {
  const added = new Set<string>();
  const next: ZedTask[] = [];
  for (const task of current) {
    if (!isString(task.label) || !desiredByLabel.has(task.label)) {
      next.push(task);
      continue;
    }
    if (added.has(task.label)) continue;
    next.push(desiredByLabel.get(task.label) ?? task);
    added.add(task.label);
  }
  for (const task of desired) {
    if (isString(task.label) && !added.has(task.label)) next.push(task);
  }
  return next;
}

function updateTasks(source: string, desired: readonly ZedTask[], replace: boolean): UpdateResult {
  const current = parseZedTasks(source);
  const desiredByLabel = new Map(
    desired.flatMap((task) => (isString(task.label) ? [[task.label, task] as const] : [])),
  );
  const conflicts = conflictingTaskLabels(current, desiredByLabel);
  if (conflicts.size > 0 && !replace) return { changed: false, conflict: true, source };

  const next = mergeDesiredTasks(current, desired, desiredByLabel);
  return sameValue(current, next)
    ? { changed: false, conflict: false, source }
    : { changed: true, conflict: false, source: serializeTasks(next) };
}

function removeTasks(source: string): RemoveResult {
  const current = parseZedTasks(source);
  const labels = new Set<string>(TASK_LABELS);
  const retained = current.filter((task) => !isString(task.label) || !labels.has(task.label));
  return retained.length === current.length
    ? { changed: false, source }
    : { changed: true, source: serializeTasks(retained) };
}

async function readExisting(path: string): Promise<{ exists: boolean; source: string }> {
  try {
    return { exists: true, source: await readFile(path, "utf8") };
  } catch (failure) {
    // SAFETY: filesystem APIs may throw arbitrary runtime values; errorCode validates before access.
    const cause = failure as BoundaryValue;
    if (errorCode(cause) === "ENOENT") return { exists: false, source: "{}\n" };
    throw failure;
  }
}

async function writeWithBackup(path: string, source: string, existed: boolean): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  if (existed) await copyFile(path, `${path}.bak`);
  const temporary = `${path}.choco-pi-${process.pid}.tmp`;
  await writeFile(temporary, source, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, path);
}

function isRemote(environment: NodeJS.ProcessEnv): boolean {
  return [
    environment.ZED_REMOTE_SERVER,
    environment.SSH_CONNECTION,
    environment.SSH_TTY,
    environment.REMOTE_CONTAINERS,
  ].some((value) => value !== undefined && value !== "");
}

const USAGE =
  "Usage: choco-pi-acp zed setup|doctor|remove [--dry-run|--apply] [--replace] [--zed-config-dir <dir>]";

type ExistingFile = { exists: boolean; source: string };

type ZedSetupPaths = {
  configDirectory: string | undefined;
  settingsPath: string;
  tasksPath: string;
};

type DesiredDefinitions = { agent: DesiredAgent; tasks: ZedTask[] };

type ZedChange = {
  action: "setup" | "remove";
  replace: boolean;
  dryRun: boolean;
  paths: ZedSetupPaths;
  currentSettings: ExistingFile;
  currentTasks: ExistingFile;
  desired: DesiredDefinitions;
};

async function resolveZedSetupPaths(
  zedConfigDirectory: string | undefined,
  dependencies: ZedSetupDependencies,
  environment: NodeJS.ProcessEnv,
): Promise<ZedSetupPaths> {
  if (zedConfigDirectory === undefined) {
    const settingsPath =
      dependencies.settingsPath ??
      detectZedSettingsPath({
        environment,
        homeDirectory: dependencies.homeDirectory,
        platform: dependencies.platform,
      });
    return {
      configDirectory: undefined,
      settingsPath,
      tasksPath: dependencies.tasksPath ?? join(dirname(settingsPath), "tasks.json"),
    };
  }
  const configDirectory = await resolveZedConfigDirectory(zedConfigDirectory);
  return {
    configDirectory,
    settingsPath: join(configDirectory, "settings.json"),
    tasksPath: join(configDirectory, "tasks.json"),
  };
}

function launchCommandPath(launch: ZedLaunch, commandPath: string): string {
  return launch.kind === "standalone" ? launch.launcherPath : commandPath;
}

function reportSetupContext(
  output: Output,
  environment: NodeJS.ProcessEnv,
  paths: ZedSetupPaths,
  commandPath: string,
): void {
  output(`Project execution: ${isRemote(environment) ? "remote" : "local"}`);
  if (paths.configDirectory !== undefined) {
    output(`Zed config directory: ${paths.configDirectory}`);
  }
  output(`Zed settings: ${paths.settingsPath}`);
  output(`Zed tasks: ${paths.tasksPath}`);
  output(`Command path: ${commandPath}`);
  output(`${EMBEDDED_CONTEXT_ENV}=true`);
}

function readZedConfigFiles(paths: ZedSetupPaths): Promise<[ExistingFile, ExistingFile]> {
  return Promise.all([
    readExisting(paths.settingsPath),
    readExisting(paths.tasksPath).then((current) =>
      current.exists ? current : { exists: false, source: "[]\n" },
    ),
  ]);
}

function doctorStatus(result: UpdateResult, subject: "agent" | "task"): string {
  if (result.conflict) return `Status: conflicting choco-pi ${subject} definition`;
  return result.changed ? "Status: setup required" : "Status: configured";
}

function isUpToDate(result: UpdateResult): boolean {
  return !result.conflict && !result.changed;
}

function reportDoctorStatus(
  output: Output,
  currentSettings: ExistingFile,
  currentTasks: ExistingFile,
  desired: DesiredDefinitions,
): number {
  const settingsResult = updateAgent(currentSettings.source, desired.agent, false);
  const tasksResult = updateTasks(currentTasks.source, desired.tasks, false);
  output(`Settings status: ${doctorStatus(settingsResult, "agent")}`);
  output(`Tasks status: ${doctorStatus(tasksResult, "task")}`);
  const healthy = isUpToDate(settingsResult) && isUpToDate(tasksResult);
  output(`Status: ${healthy ? "configured" : "setup required"}`);
  return healthy ? 0 : 1;
}

type PlannedChanges = { settings: UpdateResult; tasks: UpdateResult };

function plannedChanges(change: ZedChange): PlannedChanges {
  const { currentSettings, currentTasks, desired, replace } = change;
  if (change.action === "setup") {
    return {
      settings: updateAgent(currentSettings.source, desired.agent, replace),
      tasks: updateTasks(currentTasks.source, desired.tasks, replace),
    };
  }
  return {
    settings: { ...removeAgent(currentSettings.source), conflict: false },
    tasks: { ...removeTasks(currentTasks.source), conflict: false },
  };
}

async function writeChangedConfig(
  output: Output,
  label: string,
  path: string,
  source: string,
  existed: boolean,
): Promise<void> {
  await writeWithBackup(path, source, existed);
  output(`${label}; backup: ${existed ? `${path}.bak` : "not needed"}`);
}

async function applyZedChange(output: Output, change: ZedChange): Promise<number> {
  const { action, paths } = change;
  const { settings, tasks } = plannedChanges(change);
  if (settings.conflict || tasks.conflict) {
    output(
      "Refusing to replace an existing choco-pi agent or task definition; rerun with --replace.",
    );
    return 1;
  }
  if (change.dryRun) {
    output("Dry run: no files written.");
    output(`Intended settings (${paths.settingsPath}):`);
    output(settings.source);
    output(`Intended tasks (${paths.tasksPath}):`);
    output(tasks.source);
    return 0;
  }
  if (!settings.changed && !tasks.changed) {
    output(
      action === "setup" ? "No changes required." : "No choco-pi agent or task definitions found.",
    );
    return 0;
  }
  if (settings.changed) {
    const { settingsPath } = paths;
    const existed = change.currentSettings.exists;
    await writeChangedConfig(
      output,
      `Applied ${action} settings`,
      settingsPath,
      settings.source,
      existed,
    );
  }
  if (tasks.changed) {
    const { tasksPath } = paths;
    const existed = change.currentTasks.exists;
    await writeChangedConfig(output, `Applied ${action} tasks`, tasksPath, tasks.source, existed);
  }
  return 0;
}

export async function runZedSetupCli(
  argv: readonly string[],
  dependencies: ZedSetupDependencies = {},
): Promise<number> {
  const output = dependencies.output ?? console.log;
  try {
    const parsed = parseArguments(argv);
    const action = parsed.action;
    if (!action) {
      output(USAGE);
      return 2;
    }
    const environment = dependencies.environment ?? process.env;
    const adapterPath = resolve(dependencies.adapterPath ?? process.argv[1] ?? "choco-pi-acp");
    const commandPath = resolve(dependencies.commandPath ?? process.execPath);
    const launch = zedLaunch(environment, commandPath, adapterPath);
    const paths = await resolveZedSetupPaths(parsed.zedConfigDirectory, dependencies, environment);
    reportSetupContext(output, environment, paths, launchCommandPath(launch, commandPath));

    const [currentSettings, currentTasks] = await readZedConfigFiles(paths);
    const desired = { agent: desiredAgent(launch), tasks: desiredTasks(launch) };
    if (action === "doctor") {
      return reportDoctorStatus(output, currentSettings, currentTasks, desired);
    }
    return await applyZedChange(output, {
      action,
      replace: parsed.replace,
      dryRun: parsed.dryRun,
      paths,
      currentSettings,
      currentTasks,
      desired,
    });
  } catch (error) {
    output(`Zed setup failed: ${error instanceof Error ? error.message : "unknown error"}`);
    return 1;
  }
}
