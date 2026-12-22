import { hasRuntimeType } from "./parsing.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { chmod, lstat, readFile } from "node:fs/promises";

import { extractUpstreamCommandTokens, parseCommandInfo } from "./argv-descriptor.ts";
import {
  canonicalizeAgentBrowserNamespace,
  extractExplicitNamespace,
  extractExplicitSessionName,
  extractRequestedRestoreKey,
  getAgentBrowserSessionIdentityKey,
  isUpstreamEnvFlagEnabled,
  scanUpstreamGlobalFlagOccurrences,
} from "./argv-grammar.ts";
import {
  hasLaunchScopedFlagToken,
  MANAGED_RESTORE_INCOMPATIBLE_BOOLEAN_ENVS,
  MANAGED_RESTORE_INCOMPATIBLE_ENVS,
  MANAGED_RESTORE_INCOMPATIBLE_FLAGS,
} from "./launch-scoped-flags.ts";
import {
  createManagedSessionRestoreKey,
  ensureManagedSessionRestoreStorageIsSecure,
  getManagedSessionRestoreScope,
  getManagedSessionRestoreProtectedStorageEnv,
  hasManagedSessionRestoreProjectIdentity,
  resolveManagedSessionRestoreHome,
} from "./managed-session-storage.ts";
import { parseUserBatchStdin } from "./orchestration/batch-stdin.ts";
import { getAgentBrowserProcessEnvironment } from "./process-environment.ts";
import { getSecureTempSessionId, writeSecureTempFile } from "./temp.ts";

export {
  createManagedSessionRestoreKey,
  ensureManagedSessionRestoreStorageIsSecure,
  getManagedSessionRestoreScope,
} from "./managed-session-storage.ts";
export { pruneOwnedManagedSessionRestoreSnapshots } from "./managed-session-snapshots.ts";

const AGENT_BROWSER_CONFIG_ENV = "AGENT_BROWSER_CONFIG";
const AGENT_BROWSER_RESTORE_ENV = "AGENT_BROWSER_RESTORE";
const MANAGED_SESSION_RESTORE_ENV = "PI_AGENT_BROWSER_MANAGED_SESSION_RESTORE";
export const MANAGED_SESSION_NAME_PREFIX = "piab-";
const MANAGED_SESSION_RESTORE_EMPTY_CONFIG_CONTENT = "{}\n";
const MANAGED_SESSION_RESTORE_EMPTY_CONFIG_NAME =
  ".pi-agent-browser-managed-restore-config-v1.json";
const MANAGED_SESSION_RESTORE_SPAWN_PINNED_ENVS = new Set([
  AGENT_BROWSER_CONFIG_ENV,
  AGENT_BROWSER_RESTORE_ENV,
  "AGENT_BROWSER_NAMESPACE",
]);
const managedSessionRestoreEmptyConfigs = new Map<string | undefined, Promise<string>>();

function isDisabledEnvFlag(value: string | undefined): boolean {
  if (value === undefined) return false;
  return ["0", "false", "no", "off"].includes(value.trim().toLowerCase());
}

function hasUpstreamEnvValue(env: NodeJS.ProcessEnv | undefined, name: string): boolean {
  return env?.[name] !== undefined;
}

export interface ManagedSessionRestoreIdentity {
  namespace?: string;
  sessionName: string;
}

export class ManagedSessionRestoreState {
  readonly #daemonRestoreKeys = new Map<string, string | null>();
  readonly #disabled = new Set<string>();

  clear(sessionName?: string, namespace?: string): void {
    if (sessionName) {
      const identity = getAgentBrowserSessionIdentityKey(sessionName, namespace);
      this.#daemonRestoreKeys.delete(identity);
      this.#disabled.delete(identity);
    } else {
      this.#daemonRestoreKeys.clear();
      this.#disabled.clear();
    }
  }

  disable(sessionName: string | undefined, namespace?: string): void {
    if (sessionName) this.#disabled.add(getAgentBrowserSessionIdentityKey(sessionName, namespace));
  }

  getDaemonRestoreKey(
    sessionName: string | undefined,
    namespace?: string,
  ): string | null | undefined {
    return hasRuntimeType(sessionName, "string")
      ? this.#daemonRestoreKeys.get(getAgentBrowserSessionIdentityKey(sessionName, namespace))
      : undefined;
  }

  hasDaemonRestoreKey(sessionName: string | undefined, namespace?: string): boolean {
    return (
      hasRuntimeType(sessionName, "string") &&
      this.#daemonRestoreKeys.has(getAgentBrowserSessionIdentityKey(sessionName, namespace))
    );
  }

  forgetDaemonRestoreKey(sessionName: string | undefined, namespace?: string): void {
    if (sessionName)
      this.#daemonRestoreKeys.delete(getAgentBrowserSessionIdentityKey(sessionName, namespace));
  }

  isDisabled(sessionName: string | undefined, namespace?: string): boolean {
    return (
      hasRuntimeType(sessionName, "string") &&
      this.#disabled.has(getAgentBrowserSessionIdentityKey(sessionName, namespace))
    );
  }

  recordDaemonRestoreKey(
    sessionName: string | undefined,
    namespace: string | undefined,
    restoreKey: string | null,
  ): void {
    if (sessionName)
      this.#daemonRestoreKeys.set(
        getAgentBrowserSessionIdentityKey(sessionName, namespace),
        restoreKey,
      );
  }

  replace(
    identities: ManagedSessionRestoreIdentity[] = [],
    options: { preserveDaemonRestoreKeys?: boolean } = {},
  ): void {
    if (!options.preserveDaemonRestoreKeys) this.#daemonRestoreKeys.clear();
    this.#disabled.clear();
    for (const identity of identities) this.disable(identity.sessionName, identity.namespace);
  }
}

export type OwnedManagedSessionContext = {
  compatibilityUserAgent?: string;
  headedManagedAutosaveDisabled?: boolean;
  headedManagedAutosaveInterval?: string;
  cwd?: string;
  expectedDaemonRestoreKey?: string | null;
  namespace?: string;
  protectedStorageEnv?: NodeJS.ProcessEnv;
  restoreDecision?: "enabled" | "incompatible" | "opted-out";
  restoreKey?: string;
  restoreScope?: string;
  restoreSuppressed?: boolean;
  restoreState: ManagedSessionRestoreState;
  sessionName: string;
};

const ownedManagedSessionStorage = new AsyncLocalStorage<OwnedManagedSessionContext | undefined>();

export async function withOwnedManagedSessionContext<T>(
  context: OwnedManagedSessionContext | undefined,
  run: () => Promise<T>,
): Promise<T> {
  return ownedManagedSessionStorage.run(context, run);
}

export function getOwnedManagedSessionRestoreKey(): string | undefined {
  return ownedManagedSessionStorage.getStore()?.restoreKey;
}

export function resolveOwnedManagedSessionContext(options: {
  currentManagedSessionName?: string;
  currentManagedSessionNamespace?: string;
  cwd?: string;
  managedSessionName?: string;
  namespace?: string;
  recordedOwnedSession?: { cwd: string; namespace?: string; sessionName: string };
  restoreState: ManagedSessionRestoreState;
  sessionName?: string;
}): OwnedManagedSessionContext | undefined {
  const namespace = canonicalizeAgentBrowserNamespace(options.namespace);
  const currentNamespace = canonicalizeAgentBrowserNamespace(
    options.currentManagedSessionNamespace,
  );
  const recordedNamespace = canonicalizeAgentBrowserNamespace(
    options.recordedOwnedSession?.namespace,
  );
  if (
    options.recordedOwnedSession &&
    options.sessionName === options.recordedOwnedSession.sessionName &&
    namespace === recordedNamespace
  ) {
    return {
      cwd: options.recordedOwnedSession.cwd,
      namespace,
      restoreState: options.restoreState,
      sessionName: options.sessionName,
    };
  }
  if (options.managedSessionName)
    return {
      cwd: options.cwd,
      namespace,
      restoreState: options.restoreState,
      sessionName: options.managedSessionName,
    };
  if (
    options.sessionName &&
    options.sessionName === options.currentManagedSessionName &&
    namespace === currentNamespace
  ) {
    return {
      cwd: options.cwd,
      namespace,
      restoreState: options.restoreState,
      sessionName: options.sessionName,
    };
  }
  return undefined;
}

function ownedContextMatches(
  sessionName: string | undefined,
  namespace: string | undefined,
): OwnedManagedSessionContext | undefined {
  const owned = ownedManagedSessionStorage.getStore();
  return owned &&
    sessionName === owned.sessionName &&
    canonicalizeAgentBrowserNamespace(namespace) === owned.namespace
    ? owned
    : undefined;
}

export function isOwnedManagedSessionTarget(args: string[]): boolean {
  return (
    ownedContextMatches(extractExplicitSessionName(args), extractExplicitNamespace(args)) !==
    undefined
  );
}

function hasExplicitConfigArg(args: string[]): boolean {
  return scanUpstreamGlobalFlagOccurrences(args, "--config").length > 0;
}

function closesBrowserSession(args: string[]): boolean {
  return ["close", "exit", "quit"].includes(parseCommandInfo(args).command ?? "");
}

export function agentBrowserExplicitConfigIsPresent(
  parentEnv: NodeJS.ProcessEnv = getAgentBrowserProcessEnvironment(),
  args: string[] = [],
): boolean {
  return hasExplicitConfigArg(args) || hasUpstreamEnvValue(parentEnv, AGENT_BROWSER_CONFIG_ENV);
}

export async function agentBrowserConfigBlocksManagedRestore(
  _cwd: string,
  parentEnv: NodeJS.ProcessEnv = getAgentBrowserProcessEnvironment(),
  args: string[] = [],
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  return (
    !(await resolveManagedSessionRestoreHome(parentEnv, platform)) ||
    agentBrowserExplicitConfigIsPresent(parentEnv, args)
  );
}

function omitWrapperInjectedUserAgent(args: string[], enabled: boolean | undefined): string[] {
  if (!enabled) return args;
  const index = args.indexOf("--user-agent");
  return index < 0 ? args : [...args.slice(0, index), ...args.slice(index + 2)];
}

type ManagedSessionRestorePolicyOptions = {
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  parentEnv?: NodeJS.ProcessEnv;
  stdin?: string;
  wrapperInjectedUserAgent?: boolean;
};

function batchHasManagedSessionRestoreConflict(args: string[], stdin: string | undefined): boolean {
  const [command, ...commandArgs] = extractUpstreamCommandTokens(args);
  if (command !== "batch") return false;
  if (commandArgs.some((token) => token !== "--bail")) return true;
  const parsed = parseUserBatchStdin(stdin);
  if (parsed.error || !parsed.steps) return false;
  return parsed.steps.some((step) =>
    ["connect", "batch"].includes(parseCommandInfo(step).command ?? ""),
  );
}

function hasManagedSessionRestoreLaunchConflict(
  options: ManagedSessionRestorePolicyOptions,
): boolean {
  const parentEnv = options.parentEnv ?? getAgentBrowserProcessEnvironment();
  const effectiveEnv = { ...parentEnv, ...options.env };
  const args = omitWrapperInjectedUserAgent(options.args, options.wrapperInjectedUserAgent);
  if (MANAGED_RESTORE_INCOMPATIBLE_ENVS.some((name) => hasUpstreamEnvValue(effectiveEnv, name)))
    return true;
  if (
    MANAGED_RESTORE_INCOMPATIBLE_BOOLEAN_ENVS.some((name) =>
      isUpstreamEnvFlagEnabled(effectiveEnv[name]),
    )
  )
    return true;
  if (MANAGED_RESTORE_INCOMPATIBLE_FLAGS.some((flag) => hasLaunchScopedFlagToken(args, flag)))
    return true;
  if (
    parseCommandInfo(args).command === "connect" ||
    batchHasManagedSessionRestoreConflict(args, options.stdin)
  )
    return true;
  return (
    hasExplicitConfigArg(args) ||
    hasUpstreamEnvValue({ ...parentEnv, ...options.env }, AGENT_BROWSER_CONFIG_ENV)
  );
}

function managedSessionRestoreOptedOut(options: ManagedSessionRestorePolicyOptions): boolean {
  const effectiveEnv = {
    ...(options.parentEnv ?? getAgentBrowserProcessEnvironment()),
    ...options.env,
  };
  return isDisabledEnvFlag(effectiveEnv[MANAGED_SESSION_RESTORE_ENV]);
}

async function isManagedSessionRestoreIncompatible(
  options: ManagedSessionRestorePolicyOptions,
): Promise<boolean> {
  if (hasManagedSessionRestoreLaunchConflict(options)) return true;
  if (managedSessionRestoreOptedOut(options)) return false;
  const effectiveEnv = {
    ...(options.parentEnv ?? getAgentBrowserProcessEnvironment()),
    ...options.env,
  };
  const args = omitWrapperInjectedUserAgent(options.args, options.wrapperInjectedUserAgent);
  if (options.cwd && !(await hasManagedSessionRestoreProjectIdentity(options.cwd))) return true;
  if (
    options.cwd &&
    (await agentBrowserConfigBlocksManagedRestore(options.cwd, effectiveEnv, args))
  )
    return true;
  return !(await ensureManagedSessionRestoreStorageIsSecure(
    effectiveEnv,
    process.platform,
    extractExplicitNamespace(args),
  ));
}

export interface ManagedSessionRestoreEnvOptions {
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  ownedManagedSession?: boolean;
  parentEnv?: NodeJS.ProcessEnv;
  restoreState?: ManagedSessionRestoreState;
  stdin?: string;
}

function resolveManagedSessionRestorePolicy(options: ManagedSessionRestoreEnvOptions) {
  const parentEnv = options.parentEnv ?? getAgentBrowserProcessEnvironment();
  const sessionName = extractExplicitSessionName(options.args);
  const namespace = extractExplicitNamespace(options.args);
  const ownedContext = ownedContextMatches(sessionName, namespace);
  const restoreState = ownedContext?.restoreState ?? options.restoreState;
  const owned =
    (options.ownedManagedSession === true || ownedContext !== undefined) &&
    restoreState !== undefined;
  return { namespace, owned, ownedContext, parentEnv, restoreState, sessionName };
}

export function getOwnedManagedSessionNamespaceEnv(
  options: ManagedSessionRestoreEnvOptions,
): NodeJS.ProcessEnv {
  const { namespace, owned, ownedContext } = resolveManagedSessionRestorePolicy(options);
  return owned ? { AGENT_BROWSER_NAMESPACE: ownedContext?.namespace ?? namespace ?? "" } : {};
}

const DEFAULT_AUTOSAVE_INTERVAL_MS = "30000";
const MAX_U64 = 18_446_744_073_709_551_615n;

export function resolveExplicitAutosaveInterval(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (!/^\+?\d+$/.test(value)) return DEFAULT_AUTOSAVE_INTERVAL_MS;
  try {
    const parsed = BigInt(value);
    return parsed <= MAX_U64 ? parsed.toString() : DEFAULT_AUTOSAVE_INTERVAL_MS;
  } catch {
    return DEFAULT_AUTOSAVE_INTERVAL_MS;
  }
}

export function getOwnedManagedSessionCompatibilityEnv(
  options: ManagedSessionRestoreEnvOptions,
): NodeJS.ProcessEnv {
  const { owned, ownedContext } = resolveManagedSessionRestorePolicy(options);
  if (!owned || !ownedContext) return {};
  const parentEnv = options.parentEnv ?? getAgentBrowserProcessEnvironment();
  const callEnv = options.env ?? {};
  const explicitRawInterval = Object.hasOwn(callEnv, "AGENT_BROWSER_AUTOSAVE_INTERVAL_MS")
    ? callEnv.AGENT_BROWSER_AUTOSAVE_INTERVAL_MS
    : parentEnv.AGENT_BROWSER_AUTOSAVE_INTERVAL_MS;
  const explicitIntervalMatches =
    resolveExplicitAutosaveInterval(explicitRawInterval) ===
    ownedContext.headedManagedAutosaveInterval;
  const env: NodeJS.ProcessEnv = {};
  if (ownedContext.compatibilityUserAgent)
    env.AGENT_BROWSER_USER_AGENT = ownedContext.compatibilityUserAgent;
  if (ownedContext.headedManagedAutosaveInterval !== undefined && !explicitIntervalMatches) {
    env.AGENT_BROWSER_AUTOSAVE_INTERVAL_MS = ownedContext.headedManagedAutosaveInterval;
  }
  return env;
}

export function shouldOmitOwnedManagedSessionRestoreEnv(
  options: ManagedSessionRestoreEnvOptions,
): boolean {
  return resolveManagedSessionRestorePolicy(options).owned && closesBrowserSession(options.args);
}

export function canonicalizeOwnedManagedSessionCloseArgs(
  options: ManagedSessionRestoreEnvOptions,
  force = false,
): string[] {
  const policy = resolveManagedSessionRestorePolicy(options);
  if (!policy.owned || !closesBrowserSession(options.args)) return options.args;
  const sessionName = policy.ownedContext?.sessionName ?? policy.sessionName;
  if (!sessionName) return options.args;
  const namespace =
    canonicalizeAgentBrowserNamespace(policy.ownedContext?.namespace ?? policy.namespace) ?? "";
  const command = options.args.at(-1);
  const prefix = options.args.slice(0, -1);
  const safePrefixes = [
    ["--session", sessionName],
    ["--json", "--session", sessionName],
    ["--namespace", namespace, "--session", sessionName],
    ["--json", "--namespace", namespace, "--session", sessionName],
  ];
  if (
    !force &&
    command &&
    ["close", "exit", "quit"].includes(command) &&
    safePrefixes.some(
      (candidate) =>
        candidate.length === prefix.length &&
        candidate.every((token, index) => token === prefix[index]),
    )
  ) {
    return options.args;
  }
  return ["--json", "--namespace", namespace, "--session", sessionName, "close"];
}

export function forgetManagedSessionRestoreConfig(sessionId: string | undefined): void {
  managedSessionRestoreEmptyConfigs.delete(sessionId);
}

async function writeManagedSessionRestoreEmptyConfig(platform: NodeJS.Platform): Promise<string> {
  const path = await writeSecureTempFile({
    content: MANAGED_SESSION_RESTORE_EMPTY_CONFIG_CONTENT,
    prefix: MANAGED_SESSION_RESTORE_EMPTY_CONFIG_NAME.replace(/\.json$/, ""),
    suffix: ".json",
  });
  if (platform !== "win32") await chmod(path, 0o400);
  return path;
}

async function ensureManagedSessionRestoreEmptyConfig(
  platform: NodeJS.Platform,
): Promise<string | undefined> {
  const sessionId = getSecureTempSessionId();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const config =
      managedSessionRestoreEmptyConfigs.get(sessionId) ??
      writeManagedSessionRestoreEmptyConfig(platform);
    managedSessionRestoreEmptyConfigs.set(sessionId, config);
    try {
      const path = await config;
      let entry = await lstat(path);
      if (entry.isSymbolicLink() || !entry.isFile())
        throw new Error("Managed restore config is not a regular file.");
      if (platform !== "win32" && (entry.mode & 0o777) !== 0o400) {
        await chmod(path, 0o400);
        entry = await lstat(path);
      }
      if (
        entry.isSymbolicLink() ||
        !entry.isFile() ||
        (platform !== "win32" && (entry.mode & 0o777) !== 0o400)
      )
        throw new Error("Managed restore config permissions are unsafe.");
      if ((await readFile(path, "utf8")) !== MANAGED_SESSION_RESTORE_EMPTY_CONFIG_CONTENT)
        throw new Error("Managed restore config content changed.");
      return path;
    } catch {
      if (managedSessionRestoreEmptyConfigs.get(sessionId) === config)
        managedSessionRestoreEmptyConfigs.delete(sessionId);
    }
  }
  return undefined;
}

export async function getManagedSessionRestoreConfigEnv(
  restoreEnv: NodeJS.ProcessEnv,
  pinForOwnedClose = false,
): Promise<NodeJS.ProcessEnv | undefined> {
  if (restoreEnv[AGENT_BROWSER_RESTORE_ENV] === undefined && !pinForOwnedClose) return {};
  const path = await ensureManagedSessionRestoreEmptyConfig(process.platform);
  return path ? { [AGENT_BROWSER_CONFIG_ENV]: path } : undefined;
}

export async function getManagedSessionRestoreProtectedEnv(
  options: ManagedSessionRestoreEnvOptions,
  restoreEnv: NodeJS.ProcessEnv,
): Promise<NodeJS.ProcessEnv> {
  const { ownedContext } = resolveManagedSessionRestorePolicy(options);
  if (restoreEnv[AGENT_BROWSER_RESTORE_ENV] === undefined) return {};
  if (ownedContext?.protectedStorageEnv) return { ...ownedContext.protectedStorageEnv };
  const effectiveEnv = {
    ...(options.parentEnv ?? getAgentBrowserProcessEnvironment()),
    ...options.env,
  };
  return getManagedSessionRestoreProtectedStorageEnv(true, effectiveEnv);
}

async function ownedRestoreIdentityIsCurrent(
  ownedContext: OwnedManagedSessionContext,
  ownedCwd: string,
): Promise<boolean> {
  if (!ownedContext.restoreKey || !ownedContext.restoreScope) return false;
  const currentKey = await createManagedSessionRestoreKey(ownedCwd, ownedContext.restoreScope);
  if (currentKey !== ownedContext.restoreKey) return false;
  return hasManagedSessionRestoreProjectIdentity(ownedCwd);
}

export async function validateManagedSessionRestoreContextForSpawn(
  options: ManagedSessionRestoreEnvOptions,
): Promise<boolean> {
  const { namespace, ownedContext, parentEnv } = resolveManagedSessionRestorePolicy(options);
  if (closesBrowserSession(options.args) || ownedContext?.restoreDecision !== "enabled")
    return true;
  const ownedCwd = ownedContext.cwd ?? options.cwd;
  if (!(await ownedRestoreIdentityIsCurrent(ownedContext, ownedCwd))) return false;
  const effectiveEnv = { ...parentEnv, ...options.env };
  if (isDisabledEnvFlag(effectiveEnv[MANAGED_SESSION_RESTORE_ENV])) return false;
  if (
    MANAGED_RESTORE_INCOMPATIBLE_ENVS.some(
      (name) =>
        !MANAGED_SESSION_RESTORE_SPAWN_PINNED_ENVS.has(name) &&
        hasUpstreamEnvValue(effectiveEnv, name),
    )
  )
    return false;
  if (
    MANAGED_RESTORE_INCOMPATIBLE_BOOLEAN_ENVS.some((name) =>
      isUpstreamEnvFlagEnabled(effectiveEnv[name]),
    )
  )
    return false;
  if (
    options.env?.[AGENT_BROWSER_RESTORE_ENV] !== undefined &&
    options.env[AGENT_BROWSER_RESTORE_ENV] !== ownedContext.restoreKey
  )
    return false;
  return ensureManagedSessionRestoreStorageIsSecure(
    { ...effectiveEnv, ...ownedContext.protectedStorageEnv },
    process.platform,
    namespace,
  );
}

interface ActiveRestorePolicy {
  namespace: string | undefined;
  ownedContext: OwnedManagedSessionContext | undefined;
  parentEnv: NodeJS.ProcessEnv;
  restoreState: ManagedSessionRestoreState;
  sessionName: string | undefined;
}

function resolveActiveRestorePolicy(
  options: ManagedSessionRestoreEnvOptions,
): ActiveRestorePolicy | undefined {
  const { namespace, owned, ownedContext, parentEnv, restoreState, sessionName } =
    resolveManagedSessionRestorePolicy(options);
  if (!owned || !restoreState || closesBrowserSession(options.args)) return undefined;
  return { namespace, ownedContext, parentEnv, restoreState, sessionName };
}

async function isUndecidedRestoreSuppressed(
  options: ManagedSessionRestoreEnvOptions,
  policy: ActiveRestorePolicy,
): Promise<boolean> {
  const policyOptions = { ...options, parentEnv: policy.parentEnv };
  if (managedSessionRestoreOptedOut(policyOptions)) return true;
  if (policy.ownedContext?.restoreSuppressed) return true;
  return isManagedSessionRestoreIncompatible(policyOptions);
}

async function getDecidedRestoreEnv(
  options: ManagedSessionRestoreEnvOptions,
  policy: ActiveRestorePolicy,
  ownedContext: OwnedManagedSessionContext,
): Promise<NodeJS.ProcessEnv> {
  const { namespace, restoreState, sessionName } = policy;
  if (
    ownedContext.restoreDecision !== "enabled" ||
    restoreState.isDisabled(sessionName, namespace) ||
    !sessionName ||
    !ownedContext.restoreKey ||
    !(await validateManagedSessionRestoreContextForSpawn(options))
  )
    return {};
  return { [AGENT_BROWSER_RESTORE_ENV]: ownedContext.restoreKey };
}

export async function getManagedSessionRestoreEnv(
  options: ManagedSessionRestoreEnvOptions,
): Promise<NodeJS.ProcessEnv> {
  const policy = resolveActiveRestorePolicy(options);
  if (!policy) return {};
  const { namespace, ownedContext, restoreState, sessionName } = policy;
  if (ownedContext?.restoreDecision) return getDecidedRestoreEnv(options, policy, ownedContext);
  if (await isUndecidedRestoreSuppressed(options, policy)) return {};
  if (restoreState.isDisabled(sessionName, namespace) || !sessionName) return {};
  return {
    [AGENT_BROWSER_RESTORE_ENV]: await createManagedSessionRestoreKey(
      options.cwd,
      getManagedSessionRestoreScope(sessionName),
    ),
  };
}

function commitDecidedRestoreSuppression(
  options: ManagedSessionRestoreEnvOptions,
  policy: ActiveRestorePolicy,
  ownedContext: OwnedManagedSessionContext,
): void {
  const { namespace, restoreState, sessionName } = policy;
  const alreadyDisabled = restoreState.isDisabled(sessionName, namespace);
  if (ownedContext.restoreDecision !== "enabled") {
    if (options.ownedManagedSession)
      restoreState.recordDaemonRestoreKey(
        sessionName,
        namespace,
        ownedContext.expectedDaemonRestoreKey ?? null,
      );
    restoreState.disable(sessionName, namespace);
    return;
  }
  if (!options.ownedManagedSession) return;
  if (!alreadyDisabled && ownedContext.restoreKey) {
    restoreState.recordDaemonRestoreKey(sessionName, namespace, ownedContext.restoreKey);
    return;
  }
  if (alreadyDisabled && !restoreState.hasDaemonRestoreKey(sessionName, namespace)) {
    restoreState.recordDaemonRestoreKey(sessionName, namespace, null);
  }
}

export async function resolveUndecidedManagedSessionRestoreSuppression(
  options: ManagedSessionRestoreEnvOptions,
): Promise<boolean> {
  const policy = resolveActiveRestorePolicy(options);
  if (!policy || policy.ownedContext?.restoreDecision) return false;
  return isUndecidedRestoreSuppressed(options, policy);
}

export function commitManagedSessionRestoreSuppression(
  options: ManagedSessionRestoreEnvOptions,
  undecidedRestoreSuppressed: boolean,
): void {
  const policy = resolveActiveRestorePolicy(options);
  if (!policy) return;
  const { namespace, ownedContext, restoreState, sessionName } = policy;
  if (ownedContext?.restoreDecision) {
    commitDecidedRestoreSuppression(options, policy, ownedContext);
    return;
  }
  if (undecidedRestoreSuppressed) restoreState.disable(sessionName, namespace);
}

function getRestoreDecision(
  optedOut: boolean,
  incompatible: boolean,
): NonNullable<OwnedManagedSessionContext["restoreDecision"]> {
  if (optedOut) return "opted-out";
  if (incompatible) return "incompatible";
  return "enabled";
}

export async function buildOwnedManagedSessionRestoreContext(options: {
  args: string[];
  compatibilityUserAgent?: string;
  headedManagedAutosaveDisabled?: boolean;
  headedManagedAutosaveInterval?: string;
  cwd: string;
  currentManagedSessionName?: string;
  currentManagedSessionNamespace?: string;
  env?: NodeJS.ProcessEnv;
  managedSessionName?: string;
  namespace?: string;
  parentEnv?: NodeJS.ProcessEnv;
  recordedOwnedSession?: { cwd: string; namespace?: string; sessionName: string };
  restoreState: ManagedSessionRestoreState;
  sessionName?: string;
  stdin?: string;
  wrapperInjectedUserAgent?: boolean;
}): Promise<OwnedManagedSessionContext | undefined> {
  const owned = resolveOwnedManagedSessionContext(options);
  if (!owned) return undefined;
  const ownedCwd = owned.cwd ?? options.cwd;
  const policyOptions = {
    args: options.args,
    cwd: ownedCwd,
    env: options.env,
    parentEnv: options.parentEnv,
    stdin: options.stdin,
    wrapperInjectedUserAgent: options.wrapperInjectedUserAgent,
  };
  const effectiveEnv = {
    ...(options.parentEnv ?? getAgentBrowserProcessEnvironment()),
    ...options.env,
  };
  const optedOut = managedSessionRestoreOptedOut(policyOptions);
  const projectIdentityAvailable =
    !optedOut && (await hasManagedSessionRestoreProjectIdentity(ownedCwd));
  const incompatible = !optedOut && (await isManagedSessionRestoreIncompatible(policyOptions));
  const enabled = !optedOut && !incompatible;
  const restoreScope = getManagedSessionRestoreScope(owned.sessionName);
  const restoreKey = projectIdentityAvailable
    ? await createManagedSessionRestoreKey(ownedCwd, restoreScope)
    : undefined;
  const protectedStorageEnv = enabled
    ? await getManagedSessionRestoreProtectedStorageEnv(true, effectiveEnv)
    : undefined;
  return {
    ...owned,
    compatibilityUserAgent: options.compatibilityUserAgent,
    headedManagedAutosaveDisabled: options.headedManagedAutosaveDisabled,
    headedManagedAutosaveInterval: options.headedManagedAutosaveInterval,
    expectedDaemonRestoreKey: enabled
      ? restoreKey
      : extractRequestedRestoreKey(
          options.args,
          owned.sessionName,
          effectiveEnv[AGENT_BROWSER_RESTORE_ENV],
        ),
    protectedStorageEnv,
    restoreDecision: getRestoreDecision(optedOut, incompatible),
    restoreKey,
    restoreScope,
    restoreSuppressed: optedOut || incompatible,
  };
}
