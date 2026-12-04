#!/usr/bin/env node
import {
  jsonObjectOf,
  parseJsonValue,
  type JsonData,
  type JsonObject,
} from "@choco-pi/shared/json";
import {
  isNumber,
  isRuntimeArray,
  isRuntimeRecord,
  isString,
  type RuntimeValue,
} from "../../../extensions/lib/runtime-values.ts";
import {
  type CommandResult,
  type RunCommand,
  type RuntimeVersionObservation,
  probeLauncherVersion,
  readImportedSdkVersion,
} from "../../../extensions/lib/pi-runtime-identity.ts";
import {
  PI_SDK_MINIMUM,
  PI_SDK_RANGE,
  PI_SDK_REQUIREMENT,
  isSupportedPiVersion,
} from "../../../extensions/lib/pi-target.ts";
import { piAgentDir, standaloneHome } from "../../../extensions/lib/pi-paths.ts";

import { execFile } from "node:child_process";
import { access, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chocoPiSectionLocation, readChocoPiSectionResult } from "@choco-pi/shared/agent-settings";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";

export type Capability = "tui" | "subagents" | "resources" | "lsp";
export { PI_SDK_MINIMUM, PI_SDK_RANGE, PI_SDK_REQUIREMENT, isSupportedPiVersion };
type CheckStatus = "pass" | "warn" | "fail";

type Check = { id: string; status: CheckStatus; detail: string };
type Settings = { packages?: unknown; tuiMode?: unknown; extensions?: unknown };

export const DISABLED_BUILTIN_EXTENSIONS = ["codemode", "tool-search"] as const;

function projectDisablesBuiltin(entries: readonly RuntimeValue[], name: string): boolean {
  let disabled = false;
  for (const entry of entries) {
    if (!isString(entry)) continue;
    const marker = entry.charAt(0);
    if (
      (marker === "-" || marker === "!" || marker === "+") &&
      entry.slice(1) === `builtin:${name}`
    ) {
      disabled = marker !== "+";
    }
  }
  return disabled;
}

export type HarnessOptions = {
  configRoot?: string;
  agentDir?: string;
  mode: "full" | "automatic";
  requiredCapabilities?: readonly Capability[];
  nodeVersion?: string;
  signal?: AbortSignal;
  runtimeIdentity?: RuntimeVersionObservation;
  loadedBuiltinExtensions?: readonly string[];
  activeHostTools?: { chocoToolSearch: boolean; adapterTools: readonly string[] };
  readImportedRuntime?: () => Promise<RuntimeVersionObservation>;
  readText?: (target: string) => Promise<string>;
  pathExists?: (target: string) => Promise<boolean>;
  runCommand?: RunCommand;
  env?: Readonly<Record<string, string | undefined>>;
  homeDir?: string;
};

export type HarnessReport = {
  status: CheckStatus;
  configRoot: string;
  mode: "full" | "automatic";
  requiredCapabilities: Capability[] | "all";
  checks: Check[];
};

const execFileAsync = promisify(execFile);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const defaultConfigRoot = path.resolve(scriptDir, "../../..");
const capabilities = ["tui", "subagents", "resources", "lsp"] as const;
const capabilityNames = new Set<string>(capabilities);

function capabilityForCheck(id: string): Capability | undefined {
  if (id === "tui-mode") return "tui";
  if (id === "subagents") return "subagents";
  if (id === "resources") return "resources";
  if (id === "choco-pi-lsp") return "lsp";
  return undefined;
}

function isCapability(value: string): value is Capability {
  return capabilityNames.has(value);
}

async function defaultExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function defaultRun(
  command: string,
  args: readonly string[],
  options: { signal?: AbortSignal; timeoutMs: number },
): Promise<CommandResult> {
  try {
    const result = await execFileAsync(command, args, {
      encoding: "utf8",
      timeout: options.timeoutMs,
      signal: options.signal,
    });
    return { status: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error: unknown) {
    const value = isRuntimeRecord(error) ? error : {};
    return {
      status: isNumber(value.code) ? value.code : 1,
      stdout: isString(value.stdout) ? value.stdout : "",
      stderr: isString(value.stderr) ? value.stderr : "",
    };
  }
}

function numericVersion(value: string): number[] {
  return value
    .replace(/^v/, "")
    .split(".")
    .map((part) => Number.parseInt(part, 10) || 0);
}

function atLeast(actual: string, expected: string): boolean {
  const left = numericVersion(actual);
  const right = numericVersion(expected);
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    if ((left[index] || 0) !== (right[index] || 0)) return (left[index] || 0) > (right[index] || 0);
  }
  return true;
}

function hasPiEntryPoint(manifest: JsonObject): boolean {
  const entryPoints = jsonObjectOf(manifest.pi);
  if (!entryPoints) return false;
  return Object.values(entryPoints).some(
    (value) => isRuntimeArray(value) && value.some((entry) => isString(entry) && entry.length > 0),
  );
}

export function parseCliArgs(
  args: readonly string[],
): Pick<HarnessOptions, "mode" | "requiredCapabilities"> {
  if (args.length === 0) return { mode: "full" };
  if (args[0] !== "--automatic") throw new Error(`unknown argument: ${args[0]}`);

  const required: Capability[] = [];
  for (let index = 1; index < args.length; index += 1) {
    if (args[index] !== "--require") throw new Error(`unknown argument: ${args[index]}`);
    const value = args[index + 1];
    if (!value) throw new Error("--require needs a capability");
    if (!isCapability(value)) {
      throw new Error(`unknown capability: ${value}; expected one of ${capabilities.join(", ")}`);
    }
    if (!required.includes(value)) required.push(value);
    index += 1;
  }
  return { mode: "automatic", requiredCapabilities: required };
}

type AddCheck = (id: string, rawStatus: CheckStatus, detail: string) => void;

type HarnessContext = {
  options: HarnessOptions;
  configRoot: string;
  checkoutRoot: string;
  agentDir: string;
  env: Readonly<Record<string, string | undefined>>;
  readText: (target: string) => Promise<string>;
  exists: (target: string) => Promise<boolean>;
  run: RunCommand;
  add: AddCheck;
};

type PrimaryRuntime = {
  id: "active-host" | "imported-sdk";
  runtime: RuntimeVersionObservation;
};

type LoadedSettings = {
  settings: Settings;
  fromProject: boolean;
  settingsPath: string;
  projectSettingsPath: string;
};

const EXTENSION_ISSUES_NOTE =
  "Pi does not expose extension load warnings to extensions; check [Extension issues] at startup";

const REQUIRED_RESOURCES = [
  "../tsconfig.json",
  "../package.json",
  "../pnpm-lock.yaml",
  "../pnpm-workspace.yaml",
  "../scripts/install-profile.ts",
  "SYSTEM.md",
  "choco-pi-codex.json",
  "zentui.json",
  "extensions/apex-provider.ts",
  "extensions/apex-provider.json",
  "extensions/command-filter.ts",
  "extensions/context-status.ts",
  "extensions/runtime-model-prompt.ts",
  "extensions/runtime-writing-prompt.ts",
  "extensions/model-context-cap.ts",
  "extensions/review.json",
  "extensions/review/index.ts",
  "extensions/model-controls.ts",
  "extensions/session-aliases.ts",
  "extensions/session-bridge.ts",
  "extensions/tool-search.ts",
  "extensions/file-checkpoints.ts",
  "extensions/exec-session-guidance.ts",
  "extensions/harness-check.ts",
  "extensions/lib/pi-runtime-identity.ts",
  "extensions/provider-usage.ts",
  "extensions/verdict-block-render.ts",
  "review-policy.md",
  "writing-policy.md",
  "subagents.json",
  "model-guidance.md",
  "agents/general.md",
  "agents/planner.md",
  "agents/implementer.md",
  "agents/reviewer.md",
  "agents/verifier.md",
  "agents/handoff.md",
  "skills/check/SKILL.md",
  "skills/effective-writing/SKILL.md",
  "skills/task-core/SKILL.md",
  "skills/task-inline/SKILL.md",
  "skills/task/SKILL.md",
  "skills/commit/SKILL.md",
  "skills/review/SKILL.md",
  "skills/verify/SKILL.md",
  "skills/check/scripts/check-harness.ts",
  "scripts/checkout-mutation-lease.ts",
  "prompts/check.md",
  "prompts/task-inline.md",
  "prompts/task.md",
  "prompts/commit.md",
  "prompts/review.md",
];

const CORE_RESOURCES = new Set([
  "SYSTEM.md",
  "writing-policy.md",
  "skills/check/SKILL.md",
  "skills/check/scripts/check-harness.ts",
  "skills/task-core/SKILL.md",
  "scripts/checkout-mutation-lease.ts",
]);

const SUBAGENT_ROLES = ["general", "planner", "implementer", "reviewer", "verifier", "handoff"];

function isMissingFileError(error: RuntimeValue): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function nonEmptyFindings(values: readonly (string | null)[]): string[] {
  return values.filter((value): value is string => value !== null);
}

function effectiveStatus(
  id: string,
  rawStatus: CheckStatus,
  options: HarnessOptions,
  required: ReadonlySet<Capability>,
): CheckStatus {
  if (rawStatus !== "fail" || options.mode !== "automatic") return rawStatus;
  const capability = capabilityForCheck(id);
  return capability && !required.has(capability) ? "warn" : rawStatus;
}

function overallStatus(checks: readonly Check[]): CheckStatus {
  if (checks.some((check) => check.status === "fail")) return "fail";
  if (checks.some((check) => check.status === "warn")) return "warn";
  return "pass";
}

function createHarnessContext(
  options: HarnessOptions,
  required: ReadonlySet<Capability>,
  checks: Check[],
): HarnessContext {
  const configRoot = options.configRoot ?? defaultConfigRoot;
  const env = options.env ?? process.env;
  return {
    options,
    configRoot,
    checkoutRoot: path.dirname(configRoot),
    agentDir: options.agentDir ?? piAgentDir(env, options.homeDir ?? homedir()),
    env,
    readText: options.readText ?? ((target: string) => readFile(target, "utf8")),
    exists: options.pathExists ?? defaultExists,
    run: options.runCommand ?? defaultRun,
    add: (id, rawStatus, detail) => {
      checks.push({ id, status: effectiveStatus(id, rawStatus, options, required), detail });
    },
  };
}

function checkNode(context: HarnessContext): void {
  const nodeVersion = context.options.nodeVersion ?? process.version;
  context.add(
    "node",
    atLeast(nodeVersion, "24.0.0") ? "pass" : "fail",
    `${nodeVersion}; required >=24`,
  );
}

function addRuntimeVersionCheck(
  add: AddCheck,
  id: string,
  runtime: RuntimeVersionObservation,
  unavailableDetail: string,
): void {
  if (!runtime.version) {
    add(id, "fail", runtime.error ?? unavailableDetail);
    return;
  }
  const location = runtime.path ? `; ${runtime.path}` : "";
  add(
    id,
    isSupportedPiVersion(runtime.version) ? "pass" : "fail",
    `Pi ${runtime.version}; required ${PI_SDK_REQUIREMENT}${location}`,
  );
}

function checkPrimaryRuntime(add: AddCheck, primary: PrimaryRuntime): void {
  const { id, runtime } = primary;
  if (runtime.source !== id || !runtime.authoritative) {
    const authority = runtime.authoritative ? "authoritative" : "non-authoritative";
    add(
      id,
      "fail",
      `invalid primary runtime provenance: received ${runtime.source} (${authority}); expected authoritative ${id} evidence`,
    );
    return;
  }
  addRuntimeVersionCheck(add, id, runtime, `${id} version is unavailable`);
}

function checkImportedSdk(add: AddCheck, importedRuntime: RuntimeVersionObservation): void {
  if (importedRuntime.source !== "imported-sdk" || !importedRuntime.authoritative) {
    add("imported-sdk", "fail", "invalid imported SDK provenance");
    return;
  }
  addRuntimeVersionCheck(
    add,
    "imported-sdk",
    importedRuntime,
    "imported SDK version is unavailable",
  );
}

async function checkRuntimes(context: HarnessContext): Promise<PrimaryRuntime> {
  const { options, add } = context;
  const importedRuntime = await (options.readImportedRuntime ?? readImportedSdkVersion)();
  const primary: PrimaryRuntime = options.runtimeIdentity
    ? { id: "active-host", runtime: options.runtimeIdentity }
    : { id: "imported-sdk", runtime: importedRuntime };
  checkPrimaryRuntime(add, primary);
  if (primary.runtime.source !== "imported-sdk") checkImportedSdk(add, importedRuntime);
  return primary;
}

async function checkLauncher(context: HarnessContext, primary: PrimaryRuntime): Promise<void> {
  const { env, add } = context;
  const chocoLauncher = env.CHOCO_PI_LAUNCHER === "" ? undefined : env.CHOCO_PI_LAUNCHER;
  const disclaimer = `not used for ${primary.id} validation`;
  if (chocoLauncher === undefined && standaloneHome(env) !== undefined) {
    add(
      "launcher",
      "warn",
      `standalone mode without CHOCO_PI_LAUNCHER; start Pi through the choco-pi launcher; ${disclaimer}`,
    );
    return;
  }
  const launcher = await probeLauncherVersion({
    runCommand: context.run,
    signal: context.options.signal,
    executable: chocoLauncher ?? "pi",
  });
  const subject = chocoLauncher ? `choco-pi launcher ${chocoLauncher}` : "direct PATH";
  const detail = launcher.version
    ? `${subject} resolves Pi ${launcher.version}; ${disclaimer}`
    : `${subject}: ${launcher.error ?? "unavailable"}; ${disclaimer}`;
  add("launcher", launcher.version === primary.runtime.version ? "pass" : "warn", detail);
}

async function readSettingsSource(
  context: HarnessContext,
  projectSettingsPath: string,
): Promise<{ text: string; fromProject: boolean; settingsPath: string }> {
  try {
    const text = await context.readText(projectSettingsPath);
    return { text, fromProject: true, settingsPath: projectSettingsPath };
  } catch (error: unknown) {
    if (!isMissingFileError(error)) throw error;
    const settingsPath = path.join(context.agentDir, "settings.json");
    const text = await context.readText(settingsPath);
    return { text, fromProject: false, settingsPath };
  }
}

async function loadSettings(context: HarnessContext): Promise<LoadedSettings | undefined> {
  const projectSettingsPath = path.join(context.checkoutRoot, ".pi", "settings.json");
  try {
    const { text, fromProject, settingsPath } = await readSettingsSource(
      context,
      projectSettingsPath,
    );
    const parsed = jsonObjectOf(parseJsonValue(text));
    if (!parsed) throw new Error("settings.json must contain an object");
    context.add(
      "settings",
      "pass",
      fromProject ? settingsPath : `${settingsPath} (no ${projectSettingsPath})`,
    );
    return { settings: parsed, fromProject, settingsPath, projectSettingsPath };
  } catch (error: unknown) {
    context.add("settings", "fail", error instanceof Error ? error.message : String(error));
    return undefined;
  }
}

function checkTuiMode(add: AddCheck, settings: Settings): void {
  if (settings.tuiMode === "fullscreen") {
    add("tui-mode", "pass", "fullscreen application-owned scrolling enabled");
    return;
  }
  add("tui-mode", "fail", "expected tuiMode=fullscreen for stable multiplexed-terminal scrolling");
}

function bundledPackageDir(
  spec: RuntimeValue,
  loaded: LoadedSettings,
  bundledRoot: string,
): string | undefined {
  if (!isString(spec)) return undefined;
  if (/^\.\.\/packages\/[^/]+$/.test(spec)) {
    return path.resolve(path.dirname(loaded.projectSettingsPath), spec);
  }
  if (!loaded.fromProject && path.isAbsolute(spec) && path.dirname(spec) === bundledRoot) {
    return spec;
  }
  return undefined;
}

async function packageSpecError(
  context: HarnessContext,
  spec: RuntimeValue,
  packageDir: string | undefined,
): Promise<string | undefined> {
  if (!isString(spec) || packageDir === undefined) {
    return `${isString(spec) ? spec : JSON.stringify(spec)}: expected ../packages/<name>`;
  }
  try {
    const manifest = jsonObjectOf(
      parseJsonValue(await context.readText(path.join(packageDir, "package.json"))),
    );
    if (!manifest) return `${spec}: package.json must contain an object`;
    if (!hasPiEntryPoint(manifest)) return `${spec}: package.json has no pi entry point`;
    return undefined;
  } catch (error: unknown) {
    return `${spec}: ${error instanceof Error ? error.message : String(error)}`;
  }
}

async function checkPackages(context: HarnessContext, loaded: LoadedSettings): Promise<void> {
  const { packages } = loaded.settings;
  if (!isRuntimeArray(packages)) {
    context.add("packages", "fail", "settings.packages must be an array");
    return;
  }
  const bundledRoot = path.join(context.checkoutRoot, "packages");
  const bundledDir = (spec: RuntimeValue) => bundledPackageDir(spec, loaded, bundledRoot);
  const specs = loaded.fromProject
    ? packages
    : packages.filter((spec) => bundledDir(spec) !== undefined);
  const packageErrors = await Promise.all(
    specs.map((spec) => packageSpecError(context, spec, bundledDir(spec))),
  );
  const errors = packageErrors.filter((error): error is string => error !== undefined);
  if (!loaded.fromProject && specs.length === 0) {
    errors.push(
      `${loaded.settingsPath} lists no packages under ${bundledRoot}; run pnpm install:profile`,
    );
  }
  context.add(
    "packages",
    errors.length ? "fail" : "pass",
    errors.length ? errors.join("; ") : "all configured local packages have valid Pi manifests",
  );
}

function builtinList(names: readonly string[]): string {
  return names.map((name) => `builtin:${name}`).join(", ");
}

function settingsExtensionFindings(settings: Settings): string[] {
  const entries: readonly RuntimeValue[] = Array.isArray(settings.extensions)
    ? settings.extensions
    : [];
  const enabledByPolicy = DISABLED_BUILTIN_EXTENSIONS.filter(
    (name) => !entries.includes(`-builtin:${name}`) || !projectDisablesBuiltin(entries, name),
  );
  const disabledReplacements = ["mcp"].filter((name) =>
    entries.some((entry) => entry === `-builtin:${name}` || entry === `!builtin:${name}`),
  );
  return nonEmptyFindings([
    settings.extensions !== undefined && !Array.isArray(settings.extensions)
      ? "settings.extensions must be an array"
      : null,
    enabledByPolicy.length
      ? `settings.extensions does not disable ${builtinList(enabledByPolicy)}`
      : null,
    disabledReplacements.length
      ? `settings.extensions must not exclude ${builtinList(disabledReplacements)}`
      : null,
  ]);
}

function activeHostFindings(options: HarnessOptions): string[] {
  const observedLoaded = (options.loadedBuiltinExtensions ?? []).filter((name) =>
    DISABLED_BUILTIN_EXTENSIONS.some((disabled) => disabled === name),
  );
  return nonEmptyFindings([
    options.activeHostTools !== undefined && !options.activeHostTools.chocoToolSearch
      ? "active host has not registered choco-pi's tool_search"
      : null,
    options.activeHostTools?.adapterTools.length
      ? `active host registered custom MCP adapter tools: ${options.activeHostTools.adapterTools.join(", ")}`
      : null,
    observedLoaded.length
      ? `active host registered tools or commands from ${builtinList(observedLoaded)}`
      : null,
  ]);
}

function checkBuiltinExtensions(context: HarnessContext, loaded: LoadedSettings): void {
  const { options } = context;
  const findings = [...settingsExtensionFindings(loaded.settings), ...activeHostFindings(options)];
  if (findings.length) {
    context.add("builtin-extensions", "warn", [...findings, EXTENSION_ISSUES_NOTE].join("; "));
    return;
  }
  const hostEvidence =
    options.loadedBuiltinExtensions === undefined
      ? "active host not observed"
      : "active host registers no built-in codemode or tool-search tools or commands";
  const settingsLabel = loaded.fromProject ? "project" : "agent";
  context.add(
    "builtin-extensions",
    "pass",
    `${settingsLabel} settings disable builtin:codemode and builtin:tool-search and enable built-in MCP; ${hostEvidence}; ${EXTENSION_ISSUES_NOTE}`,
  );
}

async function checkSettings(context: HarnessContext): Promise<void> {
  const loaded = await loadSettings(context);
  if (!loaded) return;
  checkTuiMode(context.add, loaded.settings);
  await checkPackages(context, loaded);
  checkBuiltinExtensions(context, loaded);
}

async function readSubagentSettings(
  context: HarnessContext,
): Promise<Record<string, RuntimeValue>> {
  const bundled = jsonObjectOf(
    parseJsonValue(await context.readText(path.join(context.configRoot, "subagents.json"))),
  );
  if (!bundled) throw new Error("subagents.json must contain an object");
  const configured = await readChocoPiSectionResult(context.agentDir, "subagents");
  if (configured.kind === "absent") return bundled;
  if (configured.kind === "invalid") throw new Error(configured.diagnostic);
  const overrides = jsonObjectOf(configured.value);
  if (!overrides) {
    throw new Error(`${chocoPiSectionLocation(context.agentDir, "subagents")} must be an object`);
  }
  return { ...bundled, ...overrides };
}

async function hasOverridableRoleDefaults(context: HarnessContext, role: string): Promise<boolean> {
  const content = await context.readText(path.join(context.configRoot, "agents", `${role}.md`));
  const { frontmatter } = parseFrontmatter<Record<string, RuntimeValue>>(content);
  return (
    isString(frontmatter.model) &&
    isString(frontmatter.thinking) &&
    frontmatter.model_locked !== true
  );
}

async function checkSubagents(context: HarnessContext): Promise<void> {
  try {
    const subagents = await readSubagentSettings(context);
    const fallbackPolicyValid =
      subagents.disableDefaultAgents === true &&
      (subagents.fallbackSubagent === "none" || subagents.fallbackSubagent === "general");
    const roleValidity = await Promise.all(
      SUBAGENT_ROLES.map((role) => hasOverridableRoleDefaults(context, role)),
    );
    const invalidRoles = SUBAGENT_ROLES.filter((_role, index) => !roleValidity[index]);
    const problems = nonEmptyFindings([
      fallbackPolicyValid
        ? null
        : "expected disableDefaultAgents=true and fallbackSubagent=none|general",
      invalidRoles.length ? `locked or missing role defaults: ${invalidRoles.join(", ")}` : null,
    ]);
    context.add(
      "subagents",
      problems.length ? "fail" : "pass",
      problems.length
        ? problems.join("; ")
        : "custom roles fail closed or fall back to general; model and thinking defaults remain spawn-overridable",
    );
  } catch (error: unknown) {
    context.add("subagents", "fail", error instanceof Error ? error.message : String(error));
  }
}

function addMissingResourcesCheck(
  add: AddCheck,
  id: string,
  missing: readonly string[],
  presentDetail: string,
): void {
  add(
    id,
    missing.length ? "fail" : "pass",
    missing.length ? `missing: ${missing.join(", ")}` : presentDetail,
  );
}

async function checkResources(context: HarnessContext): Promise<void> {
  const presence = await Promise.all(
    REQUIRED_RESOURCES.map((entry) => context.exists(path.join(context.configRoot, entry))),
  );
  const missingResources = REQUIRED_RESOURCES.filter((_entry, index) => !presence[index]);
  addMissingResourcesCheck(
    context.add,
    "core-resources",
    missingResources.filter((entry) => CORE_RESOURCES.has(entry)),
    "shared instructions and mutation-ownership resources present",
  );
  addMissingResourcesCheck(
    context.add,
    "resources",
    missingResources,
    "system prompt, agents, workflows, and command aliases present",
  );
}

function manifestVersion(manifest: JsonData): string | undefined {
  const version = jsonObjectOf(manifest)?.version;
  return isString(version) ? version : undefined;
}

async function readManifestVersion(
  context: HarnessContext,
  packageRoot: string,
): Promise<string | undefined> {
  return manifestVersion(
    parseJsonValue(await context.readText(path.join(packageRoot, "package.json"))),
  );
}

async function checkLsp(context: HarnessContext): Promise<void> {
  const lspRoot = path.join(context.checkoutRoot, "packages", "choco-pi-lsp");
  try {
    const expectedVersion = await readManifestVersion(context, context.checkoutRoot);
    const version = await readManifestVersion(context, lspRoot);
    const grammarPresent = await context.exists(
      path.join(lspRoot, "grammars", "tree-sitter-typescript.wasm"),
    );
    const astGrepPresent = await context.exists(
      path.join(lspRoot, "node_modules", "@ast-grep", "napi"),
    );
    const versionMatches = expectedVersion !== undefined && version === expectedVersion;
    const problems = nonEmptyFindings([
      versionMatches
        ? null
        : `expected checkout version ${expectedVersion ?? "unknown"}, found ${version ?? "unknown"}`,
      grammarPresent ? null : "tree-sitter-typescript.wasm is missing",
      astGrepPresent ? null : "@ast-grep/napi is missing",
    ]);
    context.add(
      "choco-pi-lsp",
      problems.length ? "fail" : "pass",
      problems.length ? problems.join("; ") : `choco-pi-lsp ${version}; semantic tools available`,
    );
  } catch (error: unknown) {
    context.add("choco-pi-lsp", "fail", error instanceof Error ? error.message : String(error));
  }
}

export async function checkHarness(options: HarnessOptions): Promise<HarnessReport> {
  const required = new Set(options.requiredCapabilities ?? []);
  const checks: Check[] = [];
  const context = createHarnessContext(options, required, checks);

  checkNode(context);
  const primary = await checkRuntimes(context);
  if (options.mode === "full") await checkLauncher(context, primary);
  await checkSettings(context);
  await checkSubagents(context);
  await checkResources(context);
  await checkLsp(context);

  return {
    status: overallStatus(checks),
    configRoot: context.configRoot,
    mode: options.mode,
    requiredCapabilities: options.mode === "full" ? "all" : [...required],
    checks,
  };
}

async function main(): Promise<void> {
  let options: Pick<HarnessOptions, "mode" | "requiredCapabilities">;
  try {
    options = parseCliArgs(process.argv.slice(2));
  } catch (error: unknown) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
    return;
  }
  const report = await checkHarness(options);
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.status === "fail" ? 1 : 0;
}

async function isCliEntry(entry: string | undefined, modulePath: string): Promise<boolean> {
  if (!entry) return false;
  try {
    const [entryPath, sourcePath] = await Promise.all([realpath(entry), realpath(modulePath)]);
    return entryPath === sourcePath;
  } catch {
    return false;
  }
}

const cliEntry = process.argv[1];
const modulePath = fileURLToPath(import.meta.url);
if (await isCliEntry(cliEntry, modulePath)) await main();
