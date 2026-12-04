import { hasRuntimeType } from "./parsing.ts";
import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parseArgvDescriptor, type ArgvDescriptor } from "./argv-descriptor.ts";
import { needsManagedSession } from "./command-policy.ts";
import { getScreenshotPathTokenIndex } from "./orchestration/browser-run/artifact-paths.ts";
import {
  getUpstreamEffectiveBatchSteps,
  type BatchCommandStep,
  parseBatchCommandArgument,
  parseUserBatchStdin,
} from "./orchestration/batch-stdin.ts";
import { isUnverifiedPageTransitionCommand } from "./command-taxonomy.ts";
import {
  GLOBAL_BOOLEAN_FLAGS_WITH_OPTIONAL_VALUES,
  VALUE_FLAGS,
  extractExplicitSessionName,
  isUpstreamEnvFlagEnabled,
  optionalGlobalValueFlagConsumesNext,
} from "./argv-grammar.ts";
import {
  extractManagedSessionRestoreKeys,
  isWrapperManagedSessionName,
} from "./managed-session-capabilities.ts";
import { agentBrowserExplicitConfigIsPresent } from "./managed-session-restore.ts";
import { hasManagedSessionRestoreProjectIdentity } from "./managed-session-storage.ts";
import { getAgentBrowserProcessEnvironment } from "./process-environment.ts";

const BLOCKED_GLOBAL_STATE_MESSAGE =
  "This operation could read or modify wrapper-owned browser state outside the current checkout. Use a caller-owned state name or path instead.";
const BLOCKED_MANAGED_BROWSER_FILE_MESSAGE =
  "Browser access to local .agent-browser storage is blocked because state files can contain authenticated cookies and storage. Use guarded state commands instead.";
const BLOCKED_MANAGED_SESSION_MESSAGE =
  "This session name is reserved for a browser managed by this extension instance. Use the current managed session or a caller-owned session name instead.";
const FILE_ACCESS_FLAG_MESSAGE =
  "Browser file-access enablement is blocked because a local page could read and exfiltrate authenticated .agent-browser state.";
const UPSTREAM_CONFIG_MESSAGE =
  "Explicit upstream agent-browser config from --config or AGENT_BROWSER_CONFIG is blocked for browser-backed native calls because it can load protected state, profiles, extensions, or file-access settings. Remove that override and pass safe settings explicitly. Passive agent-browser.json files are ignored through the wrapper's protected empty config.";
const UNVERIFIED_PAGE_MESSAGE =
  "The active page became unverified after a tab, attachment, history, script, or state-load transition. Run get url or navigate explicitly to a safe URL before page-content inspection.";
const BATCH_UNVERIFIED_PAGE_MESSAGE = `${UNVERIFIED_PAGE_MESSAGE} In a batch, put get url after the transition before later content steps, or split the batch at that boundary.`;
const UNSAFE_BATCH_ARGUMENT_MESSAGE =
  "Batch command arguments could not be safely inspected. Use batch stdin JSON command arrays instead.";
const NESTED_BATCH_ARGUMENT_MESSAGE =
  "Nested batch commands are blocked by the wrapper's page-state safety policy. Flatten the batch steps instead.";
const NON_BAIL_BATCH_NAVIGATION_MESSAGE =
  "Batches that navigate before page-content access must use exact batch --bail so a failed navigation cannot expose the prior page.";
const MAX_NON_BAIL_BATCH_PAGE_STATES = 64;
const EXPLICIT_NAVIGATION_COMMANDS = new Set([
  "a11y",
  "goto",
  "navigate",
  "open",
  "pushstate",
  "visit",
  "vitals",
  "web-vitals",
]);
const FILE_PATH_GLOBAL_FLAGS = [
  "--action-policy",
  "--config",
  "--download-path",
  "--executable-path",
  "--extension",
  "--init-script",
  "--profile",
  "--screenshot-dir",
  "--state",
] as const;
const FILE_PATH_ENV_VARIABLES = [
  "AGENT_BROWSER_ACTION_POLICY",
  "AGENT_BROWSER_CONFIG",
  "AGENT_BROWSER_DOWNLOAD_PATH",
  "AGENT_BROWSER_EXECUTABLE_PATH",
  "AGENT_BROWSER_PROFILE",
  "AGENT_BROWSER_SCREENSHOT_DIR",
  "AGENT_BROWSER_SKILLS_DIR",
  "AGENT_BROWSER_SOCKET_DIR",
  "AGENT_BROWSER_STATE",
] as const;
const FILE_PATH_LIST_ENV_VARIABLES = [
  "AGENT_BROWSER_EXTENSIONS",
  "AGENT_BROWSER_INIT_SCRIPTS",
] as const;
const POSITIONAL_VALUE_FLAGS: ReadonlySet<string> = new Set([...VALUE_FLAGS, "--llms"]);

function decodeUrlComponent(value: string): string {
  let decoded = value;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    } catch {
      break;
    }
  }
  return decoded;
}

function hasAgentBrowserPathComponent(value: string): boolean {
  return decodeUrlComponent(value)
    .replaceAll("\\", "/")
    .toLowerCase()
    .split("/")
    .some((component) => {
      const windowsCanonicalComponent = component
        .replace(/^[a-z]:/i, "")
        .split(":", 1)[0]
        ?.replace(/[. ]+$/g, "");
      return windowsCanonicalComponent === ".agent-browser";
    });
}

function getFileUrlPath(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmedValue = value.replaceAll(/[\t\n\r]/g, "").trim();
  const nestedFileUrl = /^(?:(?:blob|filesystem|view-source):)*(file:.*)$/i.exec(trimmedValue)?.[1];
  if (!nestedFileUrl) return undefined;
  try {
    return fileURLToPath(new URL(nestedFileUrl));
  } catch {
    try {
      return decodeUrlComponent(new URL(nestedFileUrl).pathname);
    } catch {
      return trimmedValue;
    }
  }
}

export function isFileUrl(value: string | undefined): boolean {
  return getFileUrlPath(value) !== undefined;
}

function resolveThroughExistingAncestor(path: string): string | undefined {
  const suffix: string[] = [];
  let current = path;
  for (;;) {
    try {
      return resolve(realpathSync(current), ...suffix.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return undefined;
      suffix.push(basename(current));
      current = parent;
    }
  }
}

export function isProtectedAgentBrowserFileTarget(value: string | undefined, cwd: string): boolean {
  if (!value) return false;
  const filePath = getFileUrlPath(value);
  const windowsDrivePath = /^[a-z]:/i.test(value);
  const windowsAbsolutePath = /^[a-z]:[\\/]/i.test(value);
  const hasScheme = /^[a-z][a-z\d+.-]*:/i.test(value) && !windowsDrivePath;
  if (hasScheme && filePath === undefined) return false;
  const pathValue =
    filePath ?? (isAbsolute(value) || windowsAbsolutePath ? value : resolve(cwd, value));
  if (hasAgentBrowserPathComponent(pathValue)) return true;
  const resolvedPath = resolveThroughExistingAncestor(pathValue);
  return resolvedPath !== undefined && hasAgentBrowserPathComponent(resolvedPath);
}

export function getAgentBrowserStoragePathValidationError(
  value: string | undefined,
  cwd: string,
): string | undefined {
  return isProtectedAgentBrowserFileTarget(value, cwd)
    ? BLOCKED_MANAGED_BROWSER_FILE_MESSAGE
    : undefined;
}

export function getObservedBrowserPageValidationError(
  args: string[],
  observedUrl: string | undefined,
  cwd: string,
): string | undefined {
  if (!isFileUrl(observedUrl)) return undefined;
  if (isProtectedAgentBrowserFileTarget(observedUrl, cwd))
    return BLOCKED_MANAGED_BROWSER_FILE_MESSAGE;
  const descriptor = parseArgvDescriptor(args);
  if (descriptor.commandInfo.command === "get" && descriptor.commandInfo.subcommand === "url")
    return undefined;
  const explicitTarget = getExplicitNavigationTarget(args);
  return explicitTarget !== undefined &&
    isFileUrl(explicitTarget) &&
    !isProtectedAgentBrowserFileTarget(explicitTarget, cwd)
    ? undefined
    : BLOCKED_MANAGED_BROWSER_FILE_MESSAGE;
}

function getPositionalOperands(commandTokens: string[]): string[] {
  const values: string[] = [];
  for (let index = 1; index < commandTokens.length; index += 1) {
    const token = commandTokens[index];
    if (!token) continue;
    if (token.includes("=") && token.startsWith("-")) continue;
    if (POSITIONAL_VALUE_FLAGS.has(token)) {
      index += 1;
      continue;
    }
    if (GLOBAL_BOOLEAN_FLAGS_WITH_OPTIONAL_VALUES.has(token)) {
      if (["true", "false"].includes(commandTokens[index + 1] ?? "")) index += 1;
      continue;
    }
    if (!token.startsWith("-") || token.includes("/") || token.includes("\\")) values.push(token);
  }
  return values;
}

function getExplicitNavigationTarget(args: string[]): string | undefined {
  const descriptor = parseArgvDescriptor(args);
  const positionals = getPositionalOperands(descriptor.upstreamCommandTokens);
  if (EXPLICIT_NAVIGATION_COMMANDS.has(descriptor.commandInfo.command ?? "")) return positionals[0];
  if (descriptor.commandInfo.command === "tab" && descriptor.commandInfo.subcommand === "new")
    return positionals[1];
  return undefined;
}

function getResultingExplicitNavigationTarget(
  args: string[],
  currentPageUrl?: string,
): string | undefined {
  const target = getExplicitNavigationTarget(args);
  if (target === undefined) return undefined;
  const descriptor = parseArgvDescriptor(args);
  if (descriptor.commandInfo.command !== "pushstate") return target;
  try {
    return new URL(target).href;
  } catch {
    if (!currentPageUrl) return undefined;
    try {
      return new URL(target, currentPageUrl).href;
    } catch {
      return undefined;
    }
  }
}

function getBrowserContentUrlOperands(args: string[]): string[] {
  const descriptor = parseArgvDescriptor(args);
  const command = descriptor.commandInfo.command;
  const positionals = getPositionalOperands(descriptor.upstreamCommandTokens);
  if (["a11y", "read", "vitals", "web-vitals"].includes(command ?? ""))
    return positionals.slice(0, 1);
  if (command === "auth" && descriptor.commandInfo.subcommand === "login")
    return getFlagValues(descriptor.upstreamCommandTokens, "--url", true);
  if (command === "diff" && descriptor.commandInfo.subcommand === "url")
    return positionals.slice(1, 3);
  if (
    command === "record" &&
    ["start", "restart"].includes(descriptor.commandInfo.subcommand ?? "")
  )
    return positionals.slice(2, 3);
  return [];
}

function trimUnicodeWhitespace(value: string): string {
  return value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
}

function getRawBrowserArgsValues(
  args: string[],
  env: NodeJS.ProcessEnv,
): Array<string | undefined> {
  const values = [env.AGENT_BROWSER_ARGS];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token.startsWith("--args=")) values.push(token.slice("--args=".length));
    else if (token === "--args") values.push(args[++index]);
  }
  return values;
}

function getRawBrowserFileOperands(args: string[], env: NodeJS.ProcessEnv): string[] {
  return getRawBrowserArgsValues(args, env).flatMap(
    (value) =>
      value?.split(/[,\r\n]/).flatMap((rawToken) => {
        const token = trimUnicodeWhitespace(rawToken);
        const equalsIndex = token.indexOf("=");
        return equalsIndex < 0 ? [token] : [token, token.slice(equalsIndex + 1)];
      }) ?? [],
  );
}

function getBrowserFileEnvOperands(env: NodeJS.ProcessEnv): Array<string | undefined> {
  return [
    ...FILE_PATH_ENV_VARIABLES.map((name) =>
      env[name] === undefined ? undefined : trimUnicodeWhitespace(env[name]),
    ),
    ...FILE_PATH_LIST_ENV_VARIABLES.flatMap(
      (name) => env[name]?.split(/[,\r\n]/).map(trimUnicodeWhitespace) ?? [],
    ),
  ];
}

interface FileOperandContext {
  positionals: string[];
  subcommand: string | undefined;
  upstreamCommandTokens: string[];
}

type FileOperandExtractor = (context: FileOperandContext) => Array<string | undefined>;

function positionalsAfterSubcommandWhen(
  subcommands: readonly string[],
  firstOperandIndex: number,
): FileOperandExtractor {
  return ({ positionals, subcommand }) =>
    subcommands.includes(subcommand ?? "") ? positionals.slice(firstOperandIndex) : [];
}

function flagOperands(...flags: string[]): FileOperandExtractor {
  return ({ upstreamCommandTokens }) =>
    flags.flatMap((flag) => getFlagValues(upstreamCommandTokens, flag, true));
}

function getScreenshotPathOperand({
  upstreamCommandTokens,
}: FileOperandContext): Array<string | undefined> {
  const pathIndex = getScreenshotPathTokenIndex(upstreamCommandTokens);
  return [pathIndex === undefined ? undefined : upstreamCommandTokens[pathIndex]];
}

function getDiffFileOperands(context: FileOperandContext): Array<string | undefined> {
  return [
    ...positionalsAfterSubcommandWhen(["url"], 1)(context),
    ...flagOperands("--baseline", "--output", "-o")(context),
  ];
}

const COMMAND_FILE_OPERAND_EXTRACTORS = new Map<string, FileOperandExtractor>([
  ["read", ({ positionals }) => [positionals[0]]],
  ["upload", ({ positionals }) => positionals.slice(1)],
  ["download", ({ positionals }) => positionals.slice(1)],
  ["pdf", ({ positionals }) => [positionals[0]]],
  ["screenshot", getScreenshotPathOperand],
  ["profiler", positionalsAfterSubcommandWhen(["stop"], 1)],
  ["trace", positionalsAfterSubcommandWhen(["stop"], 1)],
  ["network", positionalsAfterSubcommandWhen(["har"], 2)],
  ["wait", flagOperands("--download", "-d")],
  ["cookies", (context) => (context.subcommand === "set" ? flagOperands("--curl")(context) : [])],
  ["state", positionalsAfterSubcommandWhen(["load", "rename", "save", "show"], 1)],
  ["diff", getDiffFileOperands],
  ["record", positionalsAfterSubcommandWhen(["start", "restart"], 1)],
]);

function getCommandFileOperands(descriptor: ArgvDescriptor): Array<string | undefined> {
  const extractOperands = COMMAND_FILE_OPERAND_EXTRACTORS.get(descriptor.commandInfo.command ?? "");
  if (!extractOperands) return [];
  return extractOperands({
    positionals: getPositionalOperands(descriptor.upstreamCommandTokens),
    subcommand: descriptor.commandInfo.subcommand,
    upstreamCommandTokens: descriptor.upstreamCommandTokens,
  });
}

function getBrowserFileOperands(args: string[], env: NodeJS.ProcessEnv): string[] {
  const descriptor = parseArgvDescriptor(args);
  const values = [
    getExplicitNavigationTarget(args),
    ...getBrowserContentUrlOperands(args),
    ...FILE_PATH_GLOBAL_FLAGS.flatMap((flag) => getFlagValues(args, flag, true)),
    ...getBrowserFileEnvOperands(env),
    ...getRawBrowserFileOperands(args, env),
    ...getCommandFileOperands(descriptor),
  ];
  return values.filter(
    (value): value is string => hasRuntimeType(value, "string") && value.length > 0,
  );
}

function rawBrowserArgsEnableFileAccess(args: string[], env: NodeJS.ProcessEnv): boolean {
  return getRawBrowserArgsValues(args, env).some(
    (value) =>
      hasRuntimeType(value, "string") &&
      /(?:^|[,\p{White_Space}])--(?:allow-file-access(?:-from-files)?|disable-web-security)(?=$|[=,\p{White_Space}])/iu.test(
        value,
      ),
  );
}

function fileAccessFlagIsEnabled(args: string[], env: NodeJS.ProcessEnv): boolean {
  let enabled = isUpstreamEnvFlagEnabled(env.AGENT_BROWSER_ALLOW_FILE_ACCESS);
  for (let index = 0; index < args.length; index += 1) {
    if (args[index]?.startsWith("--allow-file-access=") && !args[index]?.endsWith("=false")) {
      enabled = true;
      continue;
    }
    if (args[index] !== "--allow-file-access") continue;
    const value = args[index + 1];
    enabled = value !== "false";
    if (value === "true" || value === "false") index += 1;
  }
  return enabled;
}

interface ManagedBrowserFileAccessOptions {
  allowUnverifiedPageTransitions?: boolean;
  args: string[];
  currentPageUrl?: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  pageUrlUnknown?: boolean;
  stdin?: string;
  trustedBatchTabSelection?: boolean;
}

interface PageTargetSafety {
  closesPage: boolean;
  safelyInspectsPageTarget: boolean;
  safelyLeavesPage: boolean;
  safelySelectsUnverifiedTab: boolean;
  safelyTransitionsUnverifiedPage: boolean;
}

function classifyPageTargetSafety(
  options: ManagedBrowserFileAccessOptions,
  command: string | undefined,
  subcommand: string | undefined,
): PageTargetSafety {
  const explicitTarget = getResultingExplicitNavigationTarget(options.args, options.currentPageUrl);
  return {
    closesPage:
      ["close", "exit", "quit"].includes(command ?? "") ||
      (command === "tab" && subcommand === "close"),
    safelyInspectsPageTarget:
      (command === "tab" && subcommand === "list") || (command === "get" && subcommand === "url"),
    safelyLeavesPage:
      explicitTarget !== undefined &&
      !isFileUrl(explicitTarget) &&
      !isProtectedAgentBrowserFileTarget(explicitTarget, options.cwd),
    safelySelectsUnverifiedTab:
      command === "tab" &&
      subcommand !== undefined &&
      !["close", "list", "new"].includes(subcommand),
    safelyTransitionsUnverifiedPage:
      options.allowUnverifiedPageTransitions === true &&
      command !== "eval" &&
      isUnverifiedPageTransitionCommand(command, subcommand),
  };
}

function getFileOperandValidationError(
  options: ManagedBrowserFileAccessOptions,
  command: string | undefined,
): string | undefined {
  if (
    fileAccessFlagIsEnabled(options.args, options.env) ||
    rawBrowserArgsEnableFileAccess(options.args, options.env)
  )
    return FILE_ACCESS_FLAG_MESSAGE;
  if (getBrowserContentUrlOperands(options.args).some(isFileUrl))
    return BLOCKED_MANAGED_BROWSER_FILE_MESSAGE;
  if (
    getBrowserFileOperands(options.args, options.env).some((value) =>
      isProtectedAgentBrowserFileTarget(value, options.cwd),
    )
  )
    return BLOCKED_MANAGED_BROWSER_FILE_MESSAGE;
  if (
    command === "eval" &&
    options.stdin !== undefined &&
    /(?:\.agent-browser|%2eagent-browser)/i.test(options.stdin)
  )
    return BLOCKED_MANAGED_BROWSER_FILE_MESSAGE;
  return undefined;
}

function getCurrentPageValidationError(
  options: ManagedBrowserFileAccessOptions,
  command: string | undefined,
  safety: PageTargetSafety,
): string | undefined {
  const keepsPageOutOfReach =
    safety.closesPage || safety.safelyInspectsPageTarget || safety.safelyLeavesPage;
  if (
    options.pageUrlUnknown &&
    !keepsPageOutOfReach &&
    !safety.safelySelectsUnverifiedTab &&
    !safety.safelyTransitionsUnverifiedPage &&
    !(options.trustedBatchTabSelection && command === "tab")
  )
    return UNVERIFIED_PAGE_MESSAGE;
  if (keepsPageOutOfReach) return undefined;
  if (isProtectedAgentBrowserFileTarget(options.currentPageUrl, options.cwd))
    return BLOCKED_MANAGED_BROWSER_FILE_MESSAGE;
  if (isFileUrl(options.currentPageUrl)) return BLOCKED_MANAGED_BROWSER_FILE_MESSAGE;
  return undefined;
}

function getManagedBrowserFileAccessValidationError(
  options: ManagedBrowserFileAccessOptions,
): string | undefined {
  const { command, subcommand } = parseArgvDescriptor(options.args).commandInfo;
  const safety = classifyPageTargetSafety(options, command, subcommand);
  return (
    getFileOperandValidationError(options, command) ??
    getCurrentPageValidationError(options, command, safety)
  );
}

interface BatchCommandStepsResult {
  error?: string;
  steps: BatchCommandStep[];
}

function getBatchCommandSteps(args: string[], stdin?: string): BatchCommandStepsResult {
  const descriptor = parseArgvDescriptor(args);
  if (descriptor.commandInfo.command !== "batch") return { steps: [] };
  const steps: BatchCommandStep[] = [];
  for (const command of descriptor.upstreamCommandTokens.slice(1)) {
    if (command === "--bail") continue;
    if (decodeUrlComponent(command).toLowerCase().includes(".agent-browser"))
      return { error: BLOCKED_MANAGED_BROWSER_FILE_MESSAGE, steps: [] };
    const parsed = parseBatchCommandArgument(command);
    if (parsed.error || parsed.step === undefined)
      return { error: parsed.error ?? UNSAFE_BATCH_ARGUMENT_MESSAGE, steps: [] };
    if (parseArgvDescriptor(parsed.step).commandInfo.command === "batch")
      return { error: NESTED_BATCH_ARGUMENT_MESSAGE, steps: [] };
    steps.push(parsed.step);
  }
  const parsedStdin = parseUserBatchStdin(stdin);
  if (parsedStdin.error && steps.length === 0) return { error: parsedStdin.error, steps: [] };
  for (const step of parsedStdin.steps ?? []) {
    if (parseArgvDescriptor(step).commandInfo.command === "batch")
      return { error: NESTED_BATCH_ARGUMENT_MESSAGE, steps: [] };
    steps.push(step);
  }
  return { steps };
}

export function invocationMayNavigateToLocalFile(args: string[], stdin?: string): boolean {
  if (isFileUrl(getResultingExplicitNavigationTarget(args))) return true;
  const descriptor = parseArgvDescriptor(args);
  return getUpstreamEffectiveBatchSteps(descriptor.upstreamCommandTokens, stdin).some((step) =>
    isFileUrl(getResultingExplicitNavigationTarget(step)),
  );
}

function batchBailsOnFirstError(args: string[]): boolean {
  const descriptor = parseArgvDescriptor(args);
  return (
    descriptor.commandInfo.command === "batch" &&
    descriptor.upstreamCommandTokens.slice(1).includes("--bail")
  );
}

interface PossibleBatchPageState {
  currentPageUrl?: string;
  pageUrlUnknown: boolean;
  retainedAfterFailedNavigation: boolean;
}

function commandMayChangePageTarget(args: string[], trustedBatchTabSelection: boolean): boolean {
  const descriptor = parseArgvDescriptor(args);
  return (
    getExplicitNavigationTarget(args) !== undefined ||
    (isUnverifiedPageTransitionCommand(
      descriptor.commandInfo.command,
      descriptor.commandInfo.subcommand,
    ) &&
      !(trustedBatchTabSelection && descriptor.commandInfo.command === "tab"))
  );
}

function deduplicatePossibleBatchPageStates(
  states: PossibleBatchPageState[],
): PossibleBatchPageState[] {
  const deduplicated = new Map<string, PossibleBatchPageState>();
  for (const state of states) {
    const key = `${state.pageUrlUnknown ? "unknown" : "known"}\0${state.currentPageUrl ?? ""}`;
    const existing = deduplicated.get(key);
    if (!existing) deduplicated.set(key, state);
    else existing.retainedAfterFailedNavigation ||= state.retainedAfterFailedNavigation;
  }
  return [...deduplicated.values()];
}

export function managedSessionCommandRequiresLivePageVerification(
  args: string[],
  stdin?: string,
): boolean {
  const descriptor = parseArgvDescriptor(args);
  if (descriptor.commandInfo.command === "eval") return true;
  if (descriptor.commandInfo.command !== "batch") return false;
  const batch = getBatchCommandSteps(args, stdin);
  return (
    batch.error === undefined &&
    batch.steps.some((step) => managedSessionCommandRequiresLivePageVerification(step))
  );
}

interface ResultingPageState {
  currentPageUrl?: string;
  pageUrlUnknown: boolean;
}

export interface ManagedSessionResultingPageState extends ResultingPageState {
  pageTargetMayHaveChanged: boolean;
}

function getResultingPageState(options: {
  args: string[];
  currentPageUrl?: string;
  pageUrlUnknown: boolean;
  trustedBatchTabSelection: boolean;
}): ResultingPageState {
  const descriptor = parseArgvDescriptor(options.args);
  const rawExplicitTarget = getExplicitNavigationTarget(options.args);
  const explicitTarget = getResultingExplicitNavigationTarget(options.args, options.currentPageUrl);
  if (explicitTarget !== undefined)
    return { currentPageUrl: explicitTarget, pageUrlUnknown: false };
  if (rawExplicitTarget !== undefined) return { pageUrlUnknown: true };
  if (
    isUnverifiedPageTransitionCommand(
      descriptor.commandInfo.command,
      descriptor.commandInfo.subcommand,
    )
  ) {
    return options.trustedBatchTabSelection && descriptor.commandInfo.command === "tab"
      ? { currentPageUrl: options.currentPageUrl, pageUrlUnknown: options.pageUrlUnknown }
      : { pageUrlUnknown: true };
  }
  return { currentPageUrl: options.currentPageUrl, pageUrlUnknown: options.pageUrlUnknown };
}

export function getManagedSessionResultingPageState(options: {
  args: string[];
  currentPageUrl?: string;
  pageUrlUnknown?: boolean;
  stdin?: string;
  trustedFirstBatchTabSelection?: boolean;
}): ManagedSessionResultingPageState {
  const descriptor = parseArgvDescriptor(options.args);
  let state: ResultingPageState = {
    currentPageUrl: options.currentPageUrl,
    pageUrlUnknown: options.pageUrlUnknown ?? false,
  };
  let pageTargetMayHaveChanged = false;
  if (descriptor.commandInfo.command !== "batch") {
    pageTargetMayHaveChanged =
      getExplicitNavigationTarget(options.args) !== undefined ||
      isUnverifiedPageTransitionCommand(
        descriptor.commandInfo.command,
        descriptor.commandInfo.subcommand,
      );
    return {
      ...getResultingPageState({ ...state, args: options.args, trustedBatchTabSelection: false }),
      pageTargetMayHaveChanged,
    };
  }
  const batch = getBatchCommandSteps(options.args, options.stdin);
  if (batch.error) return { pageTargetMayHaveChanged: true, pageUrlUnknown: true };
  for (let index = 0; index < batch.steps.length; index += 1) {
    const step = batch.steps[index];
    const trustedBatchTabSelection = options.trustedFirstBatchTabSelection === true && index === 0;
    const stepDescriptor = parseArgvDescriptor(step);
    pageTargetMayHaveChanged ||=
      getExplicitNavigationTarget(step) !== undefined ||
      (isUnverifiedPageTransitionCommand(
        stepDescriptor.commandInfo.command,
        stepDescriptor.commandInfo.subcommand,
      ) &&
        !(trustedBatchTabSelection && stepDescriptor.commandInfo.command === "tab"));
    state = getResultingPageState({ ...state, args: step, trustedBatchTabSelection });
  }
  return { ...state, pageTargetMayHaveChanged };
}

export async function getCallerOwnedSessionLivePageVerificationRequirement(options: {
  args: string[];
  cwd: string;
  stdin?: string;
  trustedFirstBatchTabSelection?: boolean;
}): Promise<string | undefined> {
  const descriptor = parseArgvDescriptor(options.args);
  if (!needsManagedSession(descriptor)) return undefined;
  if (
    descriptor.commandInfo.command !== "eval" &&
    isUnverifiedPageTransitionCommand(
      descriptor.commandInfo.command,
      descriptor.commandInfo.subcommand,
    )
  )
    return undefined;
  const validationError = await getManagedSessionStateAccessValidationError({
    args: options.args,
    cwd: options.cwd,
    env: {},
    pageUrlUnknown: true,
    parentEnv: {},
    stdin: options.stdin,
    allowUnverifiedPageTransitions: true,
    trustedFirstBatchTabSelection: options.trustedFirstBatchTabSelection,
    trustedPinnedEmptyConfig: true,
  });
  return validationError === UNVERIFIED_PAGE_MESSAGE ||
    validationError === BATCH_UNVERIFIED_PAGE_MESSAGE ||
    validationError === NON_BAIL_BATCH_NAVIGATION_MESSAGE
    ? UNVERIFIED_PAGE_MESSAGE
    : undefined;
}

export function getManagedSessionTargetAccessValidationError(
  args: string[],
  ownedManagedSession: boolean,
  env: NodeJS.ProcessEnv = getAgentBrowserProcessEnvironment(),
): string | undefined {
  const sessionName = extractExplicitSessionName(args) ?? env.AGENT_BROWSER_SESSION;
  return sessionName && isWrapperManagedSessionName(sessionName) && !ownedManagedSession
    ? BLOCKED_MANAGED_SESSION_MESSAGE
    : undefined;
}

function getFlagValues(args: string[], flag: string, consumeDashValue = false): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token.startsWith(`${flag}=`)) {
      values.push(token.slice(flag.length + 1));
      continue;
    }
    if (token !== flag) continue;
    const value = args[index + 1];
    if (flag === "--restore" && !optionalGlobalValueFlagConsumesNext(flag, value)) continue;
    if (value !== undefined && (consumeDashValue || !value.startsWith("-"))) values.push(value);
  }
  return values;
}

function resolveExistingPath(cwd: string, value: string): string | undefined {
  try {
    return realpathSync(resolve(cwd, value));
  } catch {
    return undefined;
  }
}

function getReferencedValues(args: string[], cwd: string, env: NodeJS.ProcessEnv): string[] {
  const descriptor = parseArgvDescriptor(args);
  const values = [
    ...args,
    ...getFlagValues(args, "--restore"),
    ...getFlagValues(args, "--state", true),
    env.AGENT_BROWSER_RESTORE,
    env.AGENT_BROWSER_STATE,
  ].filter((value): value is string => hasRuntimeType(value, "string") && value.length > 0);
  if (
    descriptor.commandInfo.command === "state" &&
    ["clear", "load", "rename", "save", "show"].includes(descriptor.commandInfo.subcommand ?? "")
  ) {
    values.push(...descriptor.upstreamCommandTokens.slice(2));
  }
  for (const value of values.slice()) {
    const realPath = resolveExistingPath(cwd, value);
    if (realPath) values.push(realPath);
  }
  return values;
}

export interface ManagedSessionStateAccessOptions {
  allowUnverifiedPageTransitions?: boolean;
  args: string[];
  currentPageUrl?: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  managedSessionRestoreKey?: string;
  pageUrlUnknown?: boolean;
  parentEnv?: NodeJS.ProcessEnv;
  stdin?: string;
  trustedPinnedEmptyConfig?: boolean;
  trustedFirstBatchTabSelection?: boolean;
}

const FAILED_NAVIGATION_HAZARD_ERRORS = [
  BLOCKED_MANAGED_BROWSER_FILE_MESSAGE,
  UNVERIFIED_PAGE_MESSAGE,
];

function normalizeBatchArgumentError(error: string): string {
  if (
    error === BLOCKED_MANAGED_BROWSER_FILE_MESSAGE ||
    error === NESTED_BATCH_ARGUMENT_MESSAGE ||
    error.startsWith("agent_browser batch stdin")
  )
    return error;
  return UNSAFE_BATCH_ARGUMENT_MESSAGE;
}

async function getBatchStepValidationError(
  options: ManagedSessionStateAccessOptions,
  step: string[],
  possibleStates: PossibleBatchPageState[],
  trustedBatchTabSelection: boolean,
): Promise<string | undefined> {
  let directError: string | undefined;
  let failedNavigationHazard = false;
  for (const state of possibleStates) {
    const error = await getManagedSessionStateAccessValidationError({
      ...options,
      args: step,
      currentPageUrl: state.currentPageUrl,
      pageUrlUnknown: state.pageUrlUnknown,
      stdin: undefined,
      trustedFirstBatchTabSelection: trustedBatchTabSelection,
    });
    if (!error) continue;
    if (state.retainedAfterFailedNavigation && FAILED_NAVIGATION_HAZARD_ERRORS.includes(error)) {
      failedNavigationHazard = true;
    } else {
      directError ??= error;
    }
  }
  if (directError)
    return directError === UNVERIFIED_PAGE_MESSAGE ? BATCH_UNVERIFIED_PAGE_MESSAGE : directError;
  return failedNavigationHazard ? NON_BAIL_BATCH_NAVIGATION_MESSAGE : undefined;
}

function advancePossibleBatchPageStates(
  possibleStates: PossibleBatchPageState[],
  step: string[],
  trustedBatchTabSelection: boolean,
  bailOnFirstError: boolean,
): PossibleBatchPageState[] | undefined {
  const mayChangePageTarget = commandMayChangePageTarget(step, trustedBatchTabSelection);
  const nextStates: PossibleBatchPageState[] = [];
  for (const state of possibleStates) {
    const successState = getResultingPageState({
      args: step,
      currentPageUrl: state.currentPageUrl,
      pageUrlUnknown: state.pageUrlUnknown,
      trustedBatchTabSelection,
    });
    if (nextStates.length >= MAX_NON_BAIL_BATCH_PAGE_STATES) return undefined;
    nextStates.push({
      ...successState,
      retainedAfterFailedNavigation: mayChangePageTarget
        ? false
        : state.retainedAfterFailedNavigation,
    });
    if (bailOnFirstError || !mayChangePageTarget) continue;
    if (nextStates.length >= MAX_NON_BAIL_BATCH_PAGE_STATES) return undefined;
    nextStates.push({ ...state, retainedAfterFailedNavigation: true });
  }
  return nextStates;
}

async function getBatchStateAccessValidationError(
  options: ManagedSessionStateAccessOptions,
): Promise<string | undefined> {
  const batch = getBatchCommandSteps(options.args, options.stdin);
  if (batch.error) return normalizeBatchArgumentError(batch.error);
  const bailOnFirstError = batchBailsOnFirstError(options.args);
  let possibleStates: PossibleBatchPageState[] = [
    {
      currentPageUrl: options.currentPageUrl,
      pageUrlUnknown: options.pageUrlUnknown ?? false,
      retainedAfterFailedNavigation: false,
    },
  ];
  for (const [index, step] of batch.steps.entries()) {
    const trustedBatchTabSelection = options.trustedFirstBatchTabSelection === true && index === 0;
    const stepError = await getBatchStepValidationError(
      options,
      step,
      possibleStates,
      trustedBatchTabSelection,
    );
    if (stepError) return stepError;
    const nextStates = advancePossibleBatchPageStates(
      possibleStates,
      step,
      trustedBatchTabSelection,
      bailOnFirstError,
    );
    if (!nextStates) return NON_BAIL_BATCH_NAVIGATION_MESSAGE;
    possibleStates = deduplicatePossibleBatchPageStates(nextStates);
  }
  return undefined;
}

function blocksGlobalStateCommand(descriptor: ArgvDescriptor): boolean {
  const { command, subcommand } = descriptor.commandInfo;
  if (command !== "state") return false;
  if (subcommand === "clean") return true;
  if (subcommand !== "clear") return false;
  const tokens = descriptor.upstreamCommandTokens;
  const target = tokens.slice(2).find((token) => !token.startsWith("-"));
  return (
    !target ||
    tokens.includes("--all") ||
    tokens.includes("-a") ||
    isWrapperManagedSessionName(target)
  );
}

async function getRestoreKeyReferenceValidationError(
  options: ManagedSessionStateAccessOptions,
  effectiveEnv: NodeJS.ProcessEnv,
  descriptor: ArgvDescriptor,
): Promise<string | undefined> {
  const referencedValues = [
    ...getReferencedValues(options.args, options.cwd, effectiveEnv),
    ...(options.stdin ? [options.stdin] : []),
  ];
  const referencedKeys = [...new Set(referencedValues.flatMap(extractManagedSessionRestoreKeys))];
  if (referencedKeys.length === 0) return undefined;
  const { command, subcommand } = descriptor.commandInfo;
  if (command === "state" && ["rename", "save"].includes(subcommand ?? ""))
    return BLOCKED_GLOBAL_STATE_MESSAGE;
  if (
    !(await hasManagedSessionRestoreProjectIdentity(options.cwd)) ||
    !options.managedSessionRestoreKey
  )
    return BLOCKED_GLOBAL_STATE_MESSAGE;
  const currentKey = options.managedSessionRestoreKey.toLowerCase();
  return referencedKeys.every((key) => key === currentKey)
    ? undefined
    : BLOCKED_GLOBAL_STATE_MESSAGE;
}

export async function getManagedSessionStateAccessValidationError(
  options: ManagedSessionStateAccessOptions,
): Promise<string | undefined> {
  const effectiveEnv = {
    ...(options.parentEnv ?? getAgentBrowserProcessEnvironment()),
    ...options.env,
  };
  const descriptor = parseArgvDescriptor(options.args);
  const command = descriptor.commandInfo.command;
  if (["close", "exit", "quit"].includes(command ?? "")) return undefined;
  if (
    !options.trustedPinnedEmptyConfig &&
    needsManagedSession(descriptor) &&
    agentBrowserExplicitConfigIsPresent(effectiveEnv, options.args)
  )
    return UPSTREAM_CONFIG_MESSAGE;
  const isBatch = command === "batch";
  const batchError = isBatch ? await getBatchStateAccessValidationError(options) : undefined;
  if (batchError) return batchError;
  const browserFileError = getManagedBrowserFileAccessValidationError({
    allowUnverifiedPageTransitions: options.allowUnverifiedPageTransitions,
    args: options.args,
    currentPageUrl: isBatch ? undefined : options.currentPageUrl,
    cwd: options.cwd,
    env: effectiveEnv,
    pageUrlUnknown: isBatch ? false : options.pageUrlUnknown,
    stdin: options.stdin,
    trustedBatchTabSelection: options.trustedFirstBatchTabSelection,
  });
  if (browserFileError) return browserFileError;
  if (blocksGlobalStateCommand(descriptor)) return BLOCKED_GLOBAL_STATE_MESSAGE;
  return getRestoreKeyReferenceValidationError(options, effectiveEnv, descriptor);
}
