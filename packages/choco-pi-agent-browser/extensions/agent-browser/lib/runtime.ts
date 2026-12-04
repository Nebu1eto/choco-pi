import { createHash, randomUUID } from "node:crypto";
import { basename } from "node:path";

import {
  extractUpstreamCommandTokens,
  findCommandStartIndex,
  parseArgvDescriptor,
  parseCommandInfo,
  type CommandInfo,
} from "./argv-descriptor.ts";
import { batchHasSuccessfulCloseAll, getSuccessfulBatchCloseLifecycle } from "./batch-lifecycle.ts";
import {
  canonicalizeAgentBrowserNamespace,
  extractExplicitNamespace,
  extractExplicitSessionName,
  getAgentBrowserSessionIdentityKey,
  getBooleanFlagValue,
  GLOBAL_VALUE_FLAGS_ALLOWING_DASH_VALUE,
  isAgentBrowserSessionIdentityKeyInNamespace,
  isUpstreamEnvFlagEnabled,
  PREVALIDATED_VALUE_FLAGS,
  resolveAgentBrowserNamespace,
  scanUpstreamGlobalFlagOccurrences,
} from "./argv-grammar.ts";
import { needsManagedSession } from "./command-policy.ts";
import {
  isWrapperManagedSessionName,
  redactManagedSessionRestoreKeys,
} from "./managed-session-capabilities.ts";
import { isCloseAllCommand, isCloseCommand, isOpenNavigationCommand } from "./command-taxonomy.ts";
import {
  hasLaunchScopedFlagToken,
  LAUNCH_SCOPED_FLAG_DEFINITIONS,
  LAUNCH_SCOPED_FLAG_LABEL,
} from "./launch-scoped-flags.ts";
import {
  MANAGED_SESSION_NAME_PREFIX,
  type ManagedSessionRestoreIdentity,
} from "./managed-session-restore.ts";

export type { CommandInfo } from "./argv-descriptor.ts";
export {
  extractCommandTokens,
  extractUpstreamCommandTokens,
  findCommandStartIndex,
  parseArgvDescriptor,
  parseCommandInfo,
  parseWaitCommandTokens,
} from "./argv-descriptor.ts";

import {
  hasRuntimeType,
  isRecord,
  parseJsonForRedaction,
  isRuntimeArray,
  type RuntimeRecord,
  type RuntimeValue,
} from "./parsing.ts";
import type { RuntimeValue as HostValue } from "@choco-pi/shared/runtime-values";
import { getAgentBrowserProcessEnvironment } from "./process-environment.ts";
import { TARGET_AGENT_BROWSER_VERSION } from "./upstream-version.ts";

const OPENAI_HEADLESS_COMPAT_HOSTS = new Set(["chat.com", "chat.openai.com", "chatgpt.com"]);
const CLOUDFLARE_HEADLESS_COMPAT_HOST = "dash.cloudflare.com";
const AGENT_BROWSER_IDLE_TIMEOUT_ENV = "AGENT_BROWSER_IDLE_TIMEOUT_MS";
const IMPLICIT_SESSION_IDLE_TIMEOUT_ENV = "PI_AGENT_BROWSER_IMPLICIT_SESSION_IDLE_TIMEOUT_MS";
const IMPLICIT_SESSION_CLOSE_TIMEOUT_ENV = "PI_AGENT_BROWSER_IMPLICIT_SESSION_CLOSE_TIMEOUT_MS";
const DEFAULT_IMPLICIT_SESSION_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_IMPLICIT_SESSION_CLOSE_TIMEOUT_MS = 5_000;
const INSPECTION_FLAGS = new Set(["--help", "-h", "--version", "-V"]);
const SENSITIVE_VALUE_FLAGS = new Set(["--body", "--headers", "--password", "--proxy"]);
const SENSITIVE_QUERY_PARAM_PATTERN =
  /^(?:access(?:_|-)?token|api(?:_|-)?key|auth|authorization|bearer|client(?:_|-)?secret|code|cookie|id(?:_|-)?token|key|pass(?:word)?|refresh(?:_|-)?token|secret|sentry(?:_|-)?key|session(?:_|-)?id|sig(?:nature)?|token|write(?:_|-)?key)$/i;
const SENSITIVE_FIELD_NAME_PATTERN =
  /^(?:[A-Za-z0-9_-]*(?:api[_-]?key|access[_-]?key|private[_-]?key|secret(?:[_-]?(?:key|access[_-]?key))?|token|password|passwd|credentials?|database[_-]?url|db[_-]?url|connection[_-]?string|mongo(?:db)?[_-]?uri|redis[_-]?url)|[A-Za-z0-9]*(?:apiKey|ApiKey|apikey|privateKey|PrivateKey|databaseUrl|DatabaseUrl|dbUrl|DbUrl|connectionString|ConnectionString|mongoUri|MongoUri|mongodbUri|MongodbUri|mongoDbUri|MongoDbUri|redisUrl|RedisUrl|Token|Secret|Password|Credential|Credentials)|auth(?:orization)?|bearer|client(?:_|-)?secret|cookie|id(?:_|-)?token|pass(?:word)?|proxy(?:_|-)?authorization|refresh(?:_|-)?token|sentry(?:_|-)?key|session(?:_|-)?id|set(?:_|-)?cookie|sig(?:nature)?|write(?:_|-)?key|x(?:_|-)?api(?:_|-)?key)$/i;
const ENV_SECRET_ASSIGNMENT_PATTERN =
  /\b((?:export\s+)?([A-Za-z_][A-Za-z0-9_-]*)(\s*[:=]\s*))(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;]+)/g;

interface HeadlessCompatUserAgents {
  [platform: string]: string | undefined;
}

const DEFAULT_HEADLESS_COMPAT_USER_AGENT_BY_PLATFORM: HeadlessCompatUserAgents = {
  darwin:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36",
  linux:
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36",
  win32:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36",
};
const FALLBACK_HEADLESS_COMPAT_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36";
const SHELL_OPERATOR_TOKENS = new Set(["&&", "||", "|", ";", ">", ">>", "<"]);
const ANDROID_SESSION_NAME_IDENTITY_LENGTH = 20;
const MAX_PROJECT_SLUG_LENGTH = 24;
const SESSION_NAME_CWD_HASH_LENGTH = 8;
const SESSION_NAME_SESSION_ID_LENGTH = 12;

export type SessionMode = "auto" | "fresh";

export interface SessionRecoveryHint {
  exampleArgs: string[];
  exampleParams: { args: string[]; session_mode: "fresh" };
  reason: string;
  recommendedSessionMode: "fresh";
}

export interface InvalidValueFlagDetails {
  flag: string;
  index: number;
  reason: "missing-value" | "unexpected-flag";
  receivedToken?: string;
}

export interface CompatibilityWorkaround {
  id: "chatgpt-headless-user-agent" | "cloudflare-headless-user-agent";
  reason: string;
}

export interface OpenResultTabCorrection {
  selectedTab: string;
  selectionKind: "index" | "label" | "tabId";
  targetTitle?: string;
  targetUrl: string;
}

export interface ExecutionPlan {
  commandInfo: CommandInfo;
  compatibilityWorkaround?: CompatibilityWorkaround;
  effectiveArgs: string[];
  invalidValueFlag?: InvalidValueFlagDetails;
  managedSessionName?: string;
  namespace?: string;
  plainTextInspection: boolean;
  recoveryHint?: SessionRecoveryHint;
  sessionName?: string;
  startupScopedFlags: string[];
  usedImplicitSession: boolean;
  validationError?: string;
}

export interface ManagedSessionState {
  active: boolean;
  namespace?: string;
  replacedSessionName?: string;
  sessionName: string;
}

export interface RestoredManagedSessionState extends ManagedSessionState {
  closedSessionName?: string;
  freshSessionOrdinal: number;
  managedSessionRestoreDisabledIdentities: ManagedSessionRestoreIdentity[];
}

function isStringArray<Value>(value: Value): value is Value & string[] {
  return Array.isArray(value) && value.every((item) => hasRuntimeType(item, "string"));
}

function shouldRedactQueryParam(name: string): boolean {
  return SENSITIVE_QUERY_PARAM_PATTERN.test(name) || isSensitiveFieldName(name);
}

function redactUrlToken(token: string): string {
  let parsed: URL;
  try {
    parsed = new URL(token);
  } catch {
    return token;
  }

  let mutated = false;
  if (parsed.username.length > 0) {
    parsed.username = "[REDACTED]";
    mutated = true;
  }
  if (parsed.password.length > 0) {
    parsed.password = "[REDACTED]";
    mutated = true;
  }

  for (const [name] of parsed.searchParams) {
    if (shouldRedactQueryParam(name)) {
      parsed.searchParams.set(name, "[REDACTED]");
      mutated = true;
    }
  }

  const hashText = parsed.hash.startsWith("#") ? parsed.hash.slice(1) : parsed.hash;
  if (hashText.includes("=")) {
    const hashParams = new URLSearchParams(hashText);
    for (const [name] of hashParams) {
      if (shouldRedactQueryParam(name)) {
        hashParams.set(name, "[REDACTED]");
        mutated = true;
      }
    }
    if (mutated) {
      parsed.hash = `#${hashParams.toString()}`;
    }
  }

  return mutated ? parsed.toString() : token;
}

function redactLooseUrlParameterText(text: string): string {
  return text.replace(
    /([?#&])([^=&#\s]+)=([^&#\s]*)/g,
    (match, separator: string, rawName: string) => {
      let name = rawName;
      try {
        name = decodeURIComponent(rawName.replace(/\+/g, " "));
      } catch {}
      if (!shouldRedactQueryParam(name)) return match;
      return `${separator}${rawName}=[REDACTED]`;
    },
  );
}

function redactLooseUrlUserinfo(text: string): string {
  return text.replace(
    /\b([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^\s"'`/@]+)@([^\s"'`]+)/g,
    (match, prefix: string, userinfo: string, suffix: string) => {
      if (/%5Bredacted%5D/i.test(userinfo)) return match;
      if (userinfo.includes("[REDACTED]")) return redactLooseUrlParameterText(match);
      return redactLooseUrlParameterText(
        `${prefix}${userinfo.includes(":") ? "[REDACTED]:[REDACTED]" : "[REDACTED]"}@${suffix}`,
      );
    },
  );
}

function redactLooseUrlMatches(text: string): string {
  return text.replace(/\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'`<>\])]+/g, (match) =>
    redactUrlToken(match),
  );
}

const JSON_CONTAINER_CLOSERS = new Map([
  ["{", "}"],
  ["[", "]"],
]);

interface JsonStringScan {
  escaped: boolean;
  inString: boolean;
}

function advanceJsonString(scan: JsonStringScan, char: string): void {
  if (scan.escaped) {
    scan.escaped = false;
    return;
  }
  if (char === "\\") {
    scan.escaped = true;
    return;
  }
  if (char === '"') scan.inString = false;
}

function findBalancedJsonEnd(text: string, startIndex: number): number | undefined {
  const closer = JSON_CONTAINER_CLOSERS.get(text[startIndex] ?? "");
  if (!closer) return undefined;
  const stack = [closer];
  const scan: JsonStringScan = { escaped: false, inString: false };
  for (let index = startIndex + 1; index < text.length; index += 1) {
    const char = text[index];
    if (scan.inString) {
      advanceJsonString(scan, char);
      continue;
    }
    if (char === '"') {
      scan.inString = true;
      continue;
    }
    const nestedCloser = JSON_CONTAINER_CLOSERS.get(char);
    if (nestedCloser) {
      stack.push(nestedCloser);
      continue;
    }
    if (char !== "}" && char !== "]") continue;
    if (stack.pop() !== char) return undefined;
    if (stack.length === 0) return index;
  }
  return undefined;
}

function redactEmbeddedStructuredText(text: string): string {
  let output = "";
  let cursor = 0;
  while (cursor < text.length) {
    const char = text[cursor];
    if (char !== "{" && char !== "[") {
      output += char;
      cursor += 1;
      continue;
    }
    const endIndex = findBalancedJsonEnd(text, cursor);
    if (endIndex === undefined) {
      output += char;
      cursor += 1;
      continue;
    }
    const candidate = text.slice(cursor, endIndex + 1);
    try {
      const parsed: RuntimeValue = parseJsonForRedaction(candidate);
      const redacted = hasRuntimeType(parsed, "string")
        ? redactSensitiveText(parsed)
        : JSON.stringify(redactSensitiveValue(parsed));
      const original = hasRuntimeType(parsed, "string") ? parsed : JSON.stringify(parsed);
      output += redacted === original ? candidate : redacted;
    } catch {
      output += candidate;
    }
    cursor = endIndex + 1;
  }
  return output;
}

function redactStandaloneBasicCredential(text: string): string {
  return text.replace(
    /\b(Basic)\s+([A-Za-z0-9+/=]{12,})/gi,
    (match, label: string, credential: string) => {
      if (!/[0-9+/=]/.test(credential)) return match;
      return `${label} [REDACTED]`;
    },
  );
}

function credentialTrailingPunctuation(credential: string): string {
  return /^(.+?)([,.]+)$/.exec(credential)?.[2] ?? "";
}

function isBearerHelpPlaceholder(label: string, credential: string, trailing: string): boolean {
  return (
    label.toLowerCase() === "authorization bearer" &&
    credential.toLowerCase() === "token" &&
    trailing === ")"
  );
}

function formatRedactedCredential(label: string, credential: string, trailing = ""): string {
  return `${label} [REDACTED]${credentialTrailingPunctuation(credential)}${trailing}`;
}

function redactBearerCredentials(text: string): string {
  return text
    .replace(
      /\b(Authorization\s*:\s*Bearer)\s+([^\s"',)[\]]+)([),.]?)/gi,
      (_match, label: string, credential: string, trailing: string) => {
        return formatRedactedCredential(label, credential, trailing);
      },
    )
    .replace(
      /\b((?:Authorization\s+)?Bearer)\s+([^\s"',)[\]]+)([),.]?)/gi,
      (match, label: string, credential: string, trailing: string) => {
        if (isBearerHelpPlaceholder(label, credential, trailing)) return match;
        return formatRedactedCredential(label, credential, trailing);
      },
    );
}

export function isSensitiveFieldName(key: string): boolean {
  SENSITIVE_FIELD_NAME_PATTERN.lastIndex = 0;
  return SENSITIVE_FIELD_NAME_PATTERN.test(key);
}

function isEnvSecretAssignmentKey(key: string): boolean {
  if (!isSensitiveFieldName(key)) return false;
  if (key.includes("_") || key.includes("-") || key === key.toUpperCase()) return true;
  return /(?:apiKey|ApiKey|privateKey|PrivateKey|databaseUrl|DatabaseUrl|dbUrl|DbUrl|connectionString|ConnectionString|mongoUri|MongoUri|mongodbUri|MongodbUri|mongoDbUri|MongoDbUri|redisUrl|RedisUrl|Token|Secret|Password|Credential|Credentials)$/.test(
    key,
  );
}

function redactEnvSecretAssignments(text: string): string {
  return text.replace(ENV_SECRET_ASSIGNMENT_PATTERN, (match, prefix: string, key: string) => {
    if (!isEnvSecretAssignmentKey(key)) return match;
    return `${prefix}[REDACTED]`;
  });
}

export function redactSensitiveText(text: string): string {
  return redactEmbeddedStructuredText(
    redactEnvSecretAssignments(
      redactStandaloneBasicCredential(
        redactBearerCredentials(
          redactLooseUrlUserinfo(redactLooseUrlMatches(redactManagedSessionRestoreKeys(text))),
        )
          .replace(/\b(Authorization\s*:\s*Basic)\s+[^\s",]+/gi, "$1 [REDACTED]")
          .replace(/\b(Cookie|Set-Cookie)\s*:\s*[^\n\r"]+/gi, "$1: [REDACTED]"),
      ),
    ),
  );
}

export function redactSensitiveValue(value: HostValue): RuntimeValue {
  if (hasRuntimeType(value, "string")) {
    return redactSensitiveText(value);
  }
  if (isRuntimeArray(value)) {
    return value.map((item) => redactSensitiveValue(item));
  }
  if (!isRecord(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, entryValue]) => {
      if (isSensitiveFieldName(key)) {
        return [key, "[REDACTED]"];
      }
      return [key, redactSensitiveValue(entryValue)];
    }),
  );
}

function redactFlagValue(flag: string, value: string): string {
  if (SENSITIVE_VALUE_FLAGS.has(flag)) {
    return "[REDACTED]";
  }
  return redactUrlToken(value);
}

function redactInvocationTokens(args: string[]): string[] {
  const redacted: string[] = [];
  let pendingValueFlag: string | undefined;
  for (const token of args) {
    if (pendingValueFlag) {
      redacted.push(redactFlagValue(pendingValueFlag, token));
      pendingValueFlag = undefined;
      continue;
    }
    const normalizedToken = token.split("=", 1)[0] ?? token;
    if (!SENSITIVE_VALUE_FLAGS.has(normalizedToken)) {
      redacted.push(redactSensitiveText(redactUrlToken(token)));
      continue;
    }
    if (token.includes("=")) {
      redacted.push(`${normalizedToken}=[REDACTED]`);
      continue;
    }
    redacted.push(token);
    pendingValueFlag = normalizedToken;
  }
  return redacted;
}

type CommandSecretRedaction = (args: string[], redacted: string[], commandStart: number) => void;

function redactPresentIndexes(redacted: string[], indexes: number[]): void {
  for (const index of indexes) {
    if (redacted[index] !== undefined) redacted[index] = "[REDACTED]";
  }
}

const COMMAND_SECRET_REDACTIONS: readonly CommandSecretRedaction[] = [
  (args, redacted, start) => {
    if (args[start] === "set" && args[start + 1] === "credentials")
      redactPresentIndexes(redacted, [start + 2, start + 3]);
  },
  (args, redacted, start) => {
    if (args[start] === "cookies" && args[start + 1] === "set")
      redactPresentIndexes(redacted, [start + 3]);
  },
  (args, redacted, start) => {
    if (
      args[start] === "storage" &&
      ["local", "session"].includes(args[start + 1] ?? "") &&
      args[start + 2] === "set"
    )
      redactPresentIndexes(redacted, [start + 4]);
  },
  (args, redacted, start) => {
    if (args[start] !== "clipboard" || args[start + 1] !== "write") return;
    for (let index = start + 2; index < redacted.length; index += 1) {
      redacted[index] = "[REDACTED]";
    }
  },
];

export function redactInvocationArgs(args: string[]): string[] {
  const redacted = redactInvocationTokens(args);
  const commandStartIndex = findCommandStartIndex(args);
  if (commandStartIndex === undefined) return redacted;
  for (const redactCommandSecrets of COMMAND_SECRET_REDACTIONS) {
    redactCommandSecrets(args, redacted, commandStartIndex);
  }
  return redacted;
}

export function isPlainTextInspectionArgs(args: string[]): boolean {
  return args.some((token) => INSPECTION_FLAGS.has(token));
}

function parseTimeoutMs(rawValue: string | undefined, minimumValue: number): number | undefined {
  if (!hasRuntimeType(rawValue, "string")) return undefined;
  const normalizedValue = rawValue.trim();
  if (!/^\d+$/.test(normalizedValue)) return undefined;
  const parsedValue = Number(normalizedValue);
  if (!Number.isSafeInteger(parsedValue) || parsedValue < minimumValue) {
    return undefined;
  }
  return parsedValue;
}

export function getImplicitSessionIdleTimeoutMs(
  env: NodeJS.ProcessEnv = getAgentBrowserProcessEnvironment(),
): number {
  return (
    parseTimeoutMs(env[IMPLICIT_SESSION_IDLE_TIMEOUT_ENV], 0) ??
    parseTimeoutMs(env[AGENT_BROWSER_IDLE_TIMEOUT_ENV], 0) ??
    DEFAULT_IMPLICIT_SESSION_IDLE_TIMEOUT_MS
  );
}

function countExplicitGlobalFlags(args: string[], targetFlag: "--namespace" | "--session"): number {
  return scanUpstreamGlobalFlagOccurrences(args, targetFlag).length;
}

function getUnsupportedLeadingIdentityAssignment(
  args: string[],
): "--namespace" | "--session" | undefined {
  const commandStartIndex = findCommandStartIndex(args) ?? args.length;
  for (let index = 0; index < commandStartIndex; index += 1) {
    const token = args[index];
    if (token.startsWith("--session=")) return "--session";
    if (token.startsWith("--namespace=")) return "--namespace";
    const flag = token.split("=", 1)[0] ?? token;
    if (!token.includes("=") && PREVALIDATED_VALUE_FLAGS.has(flag)) index += 1;
  }
  return undefined;
}

export function getImplicitSessionCloseTimeoutMs(
  env: NodeJS.ProcessEnv = getAgentBrowserProcessEnvironment(),
): number {
  return (
    parseTimeoutMs(env[IMPLICIT_SESSION_CLOSE_TIMEOUT_ENV], 0) ??
    DEFAULT_IMPLICIT_SESSION_CLOSE_TIMEOUT_MS
  );
}

export function resolveManagedSessionState(options: {
  command?: string;
  managedSessionName?: string;
  managedSessionNamespace?: string;
  priorActive: boolean;
  priorNamespace?: string;
  priorSessionName: string;
  succeeded: boolean;
}): ManagedSessionState {
  const { command, managedSessionName, priorActive, priorSessionName, succeeded } = options;
  const managedSessionNamespace = canonicalizeAgentBrowserNamespace(
    options.managedSessionNamespace,
  );
  const priorNamespace = canonicalizeAgentBrowserNamespace(options.priorNamespace);
  if (!managedSessionName) {
    return priorNamespace
      ? { active: priorActive, namespace: priorNamespace, sessionName: priorSessionName }
      : { active: priorActive, sessionName: priorSessionName };
  }
  if (isCloseCommand(command) && managedSessionName === priorSessionName) {
    if (managedSessionNamespace !== priorNamespace) {
      return priorNamespace
        ? { active: priorActive, namespace: priorNamespace, sessionName: priorSessionName }
        : { active: priorActive, sessionName: priorSessionName };
    }
    const active = succeeded ? false : priorActive;
    const namespace = succeeded ? undefined : priorNamespace;
    return namespace
      ? { active, namespace, sessionName: priorSessionName }
      : { active, sessionName: priorSessionName };
  }
  if (!succeeded) {
    return priorNamespace
      ? { active: priorActive, namespace: priorNamespace, sessionName: priorSessionName }
      : { active: priorActive, sessionName: priorSessionName };
  }
  const replacedSessionName =
    priorActive && priorSessionName !== managedSessionName ? priorSessionName : undefined;
  return managedSessionNamespace
    ? {
        active: true,
        namespace: managedSessionNamespace,
        replacedSessionName,
        sessionName: managedSessionName,
      }
    : { active: true, replacedSessionName, sessionName: managedSessionName };
}

export function isRestorableManagedSessionName(
  sessionName: string,
  fallbackSessionName: string,
): boolean {
  return (
    sessionName === fallbackSessionName || sessionName.startsWith(`${fallbackSessionName}-fresh-`)
  );
}

function getManagedSessionRestoreRank(options: {
  fallbackSessionName: string;
  freshSessionRanks: Map<string, number>;
  sessionName: string;
}): number | undefined {
  const { fallbackSessionName, freshSessionRanks, sessionName } = options;
  if (sessionName === fallbackSessionName) {
    return 0;
  }
  if (!sessionName.startsWith(`${fallbackSessionName}-fresh-`)) {
    return undefined;
  }
  const existingRank = freshSessionRanks.get(sessionName);
  if (existingRank !== undefined) {
    return existingRank;
  }
  const nextRank = freshSessionRanks.size + 1;
  freshSessionRanks.set(sessionName, nextRank);
  return nextRank;
}

function getRestorableManagedSessionName(
  value: RuntimeValue,
  fallbackSessionName: string,
): string | undefined {
  return hasRuntimeType(value, "string") &&
    isRestorableManagedSessionName(value, fallbackSessionName)
    ? value
    : undefined;
}

interface ClosedManagedSession {
  namespace?: string;
  sessionName: string;
}

function getElectronCleanupResults(details: RuntimeRecord<RuntimeValue>): RuntimeValue[] {
  const electron = isRecord(details.electron) ? details.electron : undefined;
  const cleanup = isRecord(electron?.cleanup) ? electron.cleanup : undefined;
  return isRuntimeArray(cleanup?.results) ? cleanup.results : [];
}

function getOptionalString(value: RuntimeValue): string | undefined {
  return hasRuntimeType(value, "string") ? value : undefined;
}

function collectCleanupClosedSessions(
  steps: RuntimeValue[],
  record: RuntimeRecord<RuntimeValue> | undefined,
  fallbackNamespace: string | undefined,
  fallbackSessionName: string,
): ClosedManagedSession[] {
  const closedSessions: ClosedManagedSession[] = [];
  for (const step of steps) {
    if (!isRecord(step) || step.resource !== "managed-session") continue;
    if (step.state !== "removed" && step.state !== "already-gone") continue;
    const sessionName =
      getRestorableManagedSessionName(step.sessionName, fallbackSessionName) ??
      getRestorableManagedSessionName(record?.sessionName, fallbackSessionName);
    const namespace = getOptionalString(step.namespace) ?? fallbackNamespace;
    if (sessionName) closedSessions.push({ namespace, sessionName });
  }
  return closedSessions;
}

function getElectronCleanupClosedManagedSessions(
  details: RuntimeRecord<RuntimeValue>,
  fallbackSessionName: string,
): ClosedManagedSession[] {
  return getElectronCleanupResults(details).flatMap((result) => {
    if (!isRecord(result) || !isRuntimeArray(result.steps)) return [];
    const record = isRecord(result.record) ? result.record : undefined;
    const fallbackNamespace =
      getOptionalString(record?.namespace) ?? getOptionalString(details.namespace);
    return collectCleanupClosedSessions(
      result.steps,
      record,
      fallbackNamespace,
      fallbackSessionName,
    );
  });
}

const ACTIVE_MANAGED_SESSION_OUTCOME_STATUSES = new Set(["created", "replaced", "unchanged"]);

interface ManagedSessionOutcomeFacts {
  activeAfter: boolean;
  closedSessionName: string | undefined;
  currentSessionName: string | undefined;
  status: string | undefined;
}

interface ManagedSessionEntryFacts {
  batchEndsClosed: boolean;
  batchRemainsActive: boolean;
  closeAllApplied: boolean;
  command: string | undefined;
  commandClosesSession: boolean;
  exitCode: number | undefined;
  explicitSessionName: string | undefined;
  messageIsError: boolean | undefined;
  namespace: string | undefined;
  outcome: ManagedSessionOutcomeFacts;
  restorableDetailSessionName: string | undefined;
  restoreDisabled: boolean;
  sessionMode: "auto" | "fresh" | undefined;
  sessionName: string | undefined;
  usedImplicitSession: boolean;
}

function readManagedSessionOutcomeFacts(
  value: RuntimeValue,
  sessionName: string | undefined,
  fallbackSessionName: string,
): ManagedSessionOutcomeFacts {
  const outcome = isRecord(value) ? value : undefined;
  const status = getOptionalString(outcome?.status);
  const currentSessionName = getOptionalString(outcome?.currentSessionName);
  const closed = status === "closed" && outcome?.succeeded === true;
  return {
    activeAfter: outcome?.activeAfter === true,
    closedSessionName: closed
      ? (getRestorableManagedSessionName(outcome?.attemptedSessionName, fallbackSessionName) ??
        getRestorableManagedSessionName(currentSessionName, fallbackSessionName) ??
        getRestorableManagedSessionName(sessionName, fallbackSessionName))
      : undefined,
    currentSessionName,
    status,
  };
}

function readSessionMode(value: RuntimeValue): "auto" | "fresh" | undefined {
  return value === "fresh" || value === "auto" ? value : undefined;
}

function readManagedSessionEntryFacts(
  message: RuntimeRecord<RuntimeValue>,
  details: RuntimeRecord<RuntimeValue>,
  args: string[],
  fallbackSessionName: string,
): ManagedSessionEntryFacts {
  const sessionName = getOptionalString(details.sessionName);
  const commandTokens = extractUpstreamCommandTokens(args);
  const command = getOptionalString(details.command) ?? parseCommandInfo(args).command;
  const batchCloseLifecycle = getSuccessfulBatchCloseLifecycle(details.batchSteps);
  const batchEndsClosed = batchCloseLifecycle?.endsClosed === true;
  return {
    batchEndsClosed,
    batchRemainsActive: batchCloseLifecycle?.endsClosed === false,
    closeAllApplied:
      details.closeAllApplied === true ||
      (message.isError !== true && isCloseAllCommand(commandTokens)) ||
      batchHasSuccessfulCloseAll(details.batchSteps),
    command,
    commandClosesSession: isCloseCommand(command) || batchEndsClosed,
    exitCode: hasRuntimeType(details.exitCode, "number") ? details.exitCode : undefined,
    explicitSessionName: extractExplicitSessionName(args),
    messageIsError: hasRuntimeType(message.isError, "boolean") ? message.isError : undefined,
    namespace: canonicalizeAgentBrowserNamespace(getOptionalString(details.namespace)),
    outcome: readManagedSessionOutcomeFacts(
      details.managedSessionOutcome,
      sessionName,
      fallbackSessionName,
    ),
    restorableDetailSessionName: getRestorableManagedSessionName(sessionName, fallbackSessionName),
    restoreDisabled: details.managedSessionRestoreDisabled === true,
    sessionMode: readSessionMode(details.sessionMode),
    sessionName,
    usedImplicitSession: details.usedImplicitSession === true,
  };
}

function selectManagedSessionName(facts: ManagedSessionEntryFacts): string | undefined {
  if (facts.outcome.closedSessionName !== undefined) return facts.outcome.closedSessionName;
  const ownsImplicitSession = facts.usedImplicitSession || facts.sessionMode === "fresh";
  if (!facts.explicitSessionName && facts.restorableDetailSessionName && ownsImplicitSession)
    return facts.restorableDetailSessionName;
  if (!facts.commandClosesSession || !facts.explicitSessionName) return undefined;
  return facts.restorableDetailSessionName === facts.explicitSessionName
    ? facts.restorableDetailSessionName
    : undefined;
}

function managedSessionEntrySucceeded(
  facts: ManagedSessionEntryFacts,
  managedSessionName: string,
): boolean {
  const { outcome } = facts;
  const outcomeRepresentsActiveCurrentSession =
    outcome.activeAfter &&
    outcome.currentSessionName === managedSessionName &&
    ACTIVE_MANAGED_SESSION_OUTCOME_STATUSES.has(outcome.status ?? "");
  if (outcomeRepresentsActiveCurrentSession || facts.batchRemainsActive) return true;
  if (facts.messageIsError === undefined)
    return facts.exitCode === undefined || facts.exitCode === 0;
  return !facts.messageIsError;
}

function getManagedSessionToolDetails(
  entry: RuntimeRecord<RuntimeValue>,
): { details: RuntimeRecord<RuntimeValue>; message: RuntimeRecord<RuntimeValue> } | undefined {
  if (entry.type !== "message") return undefined;
  const message = isRecord(entry.message) ? entry.message : undefined;
  if (message?.toolName !== "agent_browser" || !isRecord(message.details)) return undefined;
  return { details: message.details, message };
}

class ManagedSessionBranchRestorer {
  private activeRestoreRank = 0;
  private closedSessionName: string | undefined;
  private readonly fallbackSessionName: string;
  private freshSessionOrdinal = 0;
  private readonly freshSessionRanks = new Map<string, number>();
  private readonly restoreDisabledIdentities = new Map<string, ManagedSessionRestoreIdentity>();
  private restoredState: ManagedSessionState;

  constructor(fallbackSessionName: string) {
    this.fallbackSessionName = fallbackSessionName;
    this.restoredState = { active: false, sessionName: fallbackSessionName };
  }

  restoreEntry(entry: RuntimeRecord<RuntimeValue>): void {
    const toolEntry = getManagedSessionToolDetails(entry);
    if (!toolEntry) return;
    const { details, message } = toolEntry;
    const args = isStringArray(details.args) ? details.args : [];
    if (isPlainTextInspectionArgs(args)) return;
    for (const cleanupSession of getElectronCleanupClosedManagedSessions(
      details,
      this.fallbackSessionName,
    )) {
      this.applyManagedClose(cleanupSession.sessionName, cleanupSession.namespace);
    }
    const facts = readManagedSessionEntryFacts(message, details, args, this.fallbackSessionName);
    this.applyCloseAll(facts);
    this.recordRestoreDisabled(facts);
    const managedSessionName = selectManagedSessionName(facts);
    if (!managedSessionName) return;
    this.applyManagedSessionResult(facts, managedSessionName);
  }

  result(): RestoredManagedSessionState {
    const managedSessionRestoreDisabledIdentities = [...this.restoreDisabledIdentities.values()];
    const { closedSessionName, freshSessionOrdinal, restoredState } = this;
    return closedSessionName
      ? {
          ...restoredState,
          closedSessionName,
          freshSessionOrdinal,
          managedSessionRestoreDisabledIdentities,
        }
      : { ...restoredState, freshSessionOrdinal, managedSessionRestoreDisabledIdentities };
  }

  private getRestoreRank(sessionName: string): number | undefined {
    return getManagedSessionRestoreRank({
      fallbackSessionName: this.fallbackSessionName,
      freshSessionRanks: this.freshSessionRanks,
      sessionName,
    });
  }

  private applyManagedClose(sessionName: string, rawNamespace?: string): void {
    const namespace = canonicalizeAgentBrowserNamespace(rawNamespace);
    const restoreRank = this.getRestoreRank(sessionName);
    if (
      restoreRank === undefined ||
      sessionName !== this.restoredState.sessionName ||
      namespace !== this.restoredState.namespace
    )
      return;
    this.restoredState = { active: false, sessionName: this.restoredState.sessionName };
    this.closedSessionName = sessionName;
  }

  private applyCloseAll(facts: ManagedSessionEntryFacts): void {
    if (!facts.closeAllApplied || !this.restoredState.active) return;
    const restoredKey = getAgentBrowserSessionIdentityKey(
      this.restoredState.sessionName,
      this.restoredState.namespace,
    );
    const resultKey = facts.restorableDetailSessionName
      ? getAgentBrowserSessionIdentityKey(facts.restorableDetailSessionName, facts.namespace)
      : undefined;
    const retainsCurrentSession = facts.batchRemainsActive && resultKey === restoredKey;
    if (
      isAgentBrowserSessionIdentityKeyInNamespace(restoredKey, facts.namespace) &&
      !retainsCurrentSession
    ) {
      this.applyManagedClose(this.restoredState.sessionName, this.restoredState.namespace);
    }
  }

  private recordRestoreDisabled(facts: ManagedSessionEntryFacts): void {
    const { namespace, sessionName } = facts;
    if (!facts.restoreDisabled || !hasRuntimeType(sessionName, "string")) return;
    this.restoreDisabledIdentities.set(getAgentBrowserSessionIdentityKey(sessionName, namespace), {
      namespace,
      sessionName,
    });
  }

  private applyManagedSessionResult(
    facts: ManagedSessionEntryFacts,
    managedSessionName: string,
  ): void {
    const restoreRank = this.getRestoreRank(managedSessionName);
    if (restoreRank === undefined) return;
    this.freshSessionOrdinal = Math.max(this.freshSessionOrdinal, restoreRank);
    const succeeded = managedSessionEntrySucceeded(facts, managedSessionName);
    if (facts.commandClosesSession || facts.outcome.closedSessionName) {
      if (facts.batchEndsClosed || facts.outcome.closedSessionName || succeeded) {
        this.restoreDisabledIdentities.delete(
          getAgentBrowserSessionIdentityKey(managedSessionName, facts.namespace),
        );
        this.applyManagedClose(managedSessionName, facts.namespace);
      }
      return;
    }
    if (succeeded && restoreRank < this.activeRestoreRank) return;
    this.restoredState = resolveManagedSessionState({
      command: facts.command,
      managedSessionName,
      managedSessionNamespace: facts.namespace,
      priorActive: this.restoredState.active,
      priorNamespace: this.restoredState.namespace,
      priorSessionName: this.restoredState.sessionName,
      succeeded,
    });
    if (succeeded && this.restoredState.active) {
      this.activeRestoreRank = restoreRank;
      this.closedSessionName = undefined;
    }
  }
}

export function restoreManagedSessionStateFromBranch(
  branch: unknown[],
  fallbackSessionName: string,
): RestoredManagedSessionState {
  const restorer = new ManagedSessionBranchRestorer(fallbackSessionName);
  for (const entry of branch) {
    if (isRecord(entry)) restorer.restoreEntry(entry);
  }
  return restorer.result();
}

export function createEphemeralSessionSeed(): string {
  return randomUUID();
}

function createCwdHash(cwd: string): string {
  return createHash("sha256")
    .update(`cwd:${cwd}`)
    .digest("hex")
    .slice(0, SESSION_NAME_CWD_HASH_LENGTH);
}

export function createImplicitSessionName(
  sessionId: string | undefined,
  cwd: string,
  ephemeralSeed: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const normalizedSessionId = sessionId?.replaceAll("-", "").toLowerCase();
  if (platform === "android") {
    const identity = normalizedSessionId
      ? `session:${normalizedSessionId}:cwd:${cwd}`
      : `ephemeral:${cwd}:${ephemeralSeed}`;
    const digest = createHash("sha256")
      .update(identity)
      .digest("hex")
      .slice(0, ANDROID_SESSION_NAME_IDENTITY_LENGTH);
    return `${MANAGED_SESSION_NAME_PREFIX}${digest}`;
  }

  const slug =
    basename(cwd)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, MAX_PROJECT_SLUG_LENGTH) || "project";
  const cwdHash = createCwdHash(cwd);
  if (normalizedSessionId) {
    const stableSessionId = createHash("sha256")
      .update(`session:${normalizedSessionId}`)
      .digest("hex")
      .slice(0, SESSION_NAME_SESSION_ID_LENGTH);
    return `${MANAGED_SESSION_NAME_PREFIX}${slug}-${stableSessionId}-${cwdHash}`;
  }

  const digest = createHash("sha256")
    .update(`ephemeral:${cwd}:${ephemeralSeed}`)
    .digest("hex")
    .slice(0, SESSION_NAME_SESSION_ID_LENGTH);
  return `${MANAGED_SESSION_NAME_PREFIX}${slug}-${digest}-${cwdHash}`;
}

export function createFreshSessionName(
  baseSessionName: string,
  ephemeralSeed: string,
  ordinal: number,
): string {
  const suffix = createHash("sha256")
    .update(`fresh:${baseSessionName}:${ephemeralSeed}:${ordinal}`)
    .digest("hex")
    .slice(0, 10);
  return `${baseSessionName}-fresh-${suffix}`;
}

function getSingleKeyCommandValidationError(args: string[]): string | undefined {
  const { commandInfo, upstreamCommandTokens: commandTokens } = parseArgvDescriptor(args);
  const command = commandInfo.command;
  if (command !== "press" && command !== "key" && command !== "keydown" && command !== "keyup")
    return undefined;
  if (commandTokens.length === 2) return undefined;
  const label = command === "key" ? "key/press" : command;
  return `agent-browser ${label} accepts exactly one key argument. Do not pass a selector or ref to ${label}; focus or click the target first, then run ${command} <key> (for example: focus @e1, then press Enter).`;
}

function getBareMcpValidationError(args: string[]): string | undefined {
  const { commandInfo, upstreamCommandTokens: commandTokens } = parseArgvDescriptor(args);
  if (commandInfo.command !== "mcp") return undefined;
  if (commandTokens.includes("--help") || commandTokens.includes("-h")) return undefined;
  return "agent-browser mcp starts a stdio MCP server for external MCP clients, not a one-shot native agent_browser tool workflow. Use the native agent_browser tool modes directly, or configure an MCP client to launch `agent-browser mcp`. Use `mcp --help` for help.";
}

function getUnsupportedInlineWaitDownloadError(args: string[]): string | undefined {
  const descriptor = parseArgvDescriptor(args);
  if (
    descriptor.commandInfo.command !== "wait" ||
    !descriptor.upstreamCommandTokens.some((token) => token.startsWith("--download="))
  )
    return undefined;
  return `agent-browser ${TARGET_AGENT_BROWSER_VERSION} does not support \`wait --download=<path>\`. Pass the optional path as a separate argument: \`wait --download <path>\` (or \`wait -d <path>\`).`;
}

export function validateToolArgs(args: string[]): string | undefined {
  if (args.length === 0) {
    return "`args` must contain at least one agent-browser command token.";
  }

  const shellOperator = args.find((token) => SHELL_OPERATOR_TOKENS.has(token));
  if (shellOperator) {
    return `Do not pass shell operators like \`${shellOperator}\`. Pass exact agent-browser CLI arguments only.`;
  }

  const sessionModeArg = args.find(
    (token) => token === "--session-mode" || token.startsWith("--session-mode="),
  );
  if (sessionModeArg) {
    return 'Do not pass `--session-mode` in args. Use the top-level agent_browser `session_mode` field instead, for example { args: ["--profile", "Default", "open", "https://example.com"], session_mode: "fresh" }.';
  }

  return (
    getBareMcpValidationError(args) ??
    getSingleKeyCommandValidationError(args) ??
    getUnsupportedInlineWaitDownloadError(args)
  );
}

function getInvalidValueFlagDetails(args: string[]): InvalidValueFlagDetails | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (!token.startsWith("-")) {
      continue;
    }
    const normalizedToken = token.split("=", 1)[0] ?? token;
    if (!PREVALIDATED_VALUE_FLAGS.has(normalizedToken)) {
      continue;
    }
    if (token.includes("=")) {
      const value = token.slice(token.indexOf("=") + 1).trim();
      if (value.length === 0) {
        return {
          flag: normalizedToken,
          index,
          reason: "missing-value",
        };
      }
      continue;
    }
    const receivedToken = args[index + 1];
    if (
      receivedToken === undefined ||
      (normalizedToken === "--args" && receivedToken.length === 0)
    ) {
      return {
        flag: normalizedToken,
        index,
        reason: "missing-value",
      };
    }
    if (
      receivedToken.startsWith("-") &&
      !GLOBAL_VALUE_FLAGS_ALLOWING_DASH_VALUE.has(normalizedToken)
    ) {
      return {
        flag: normalizedToken,
        index,
        reason: "unexpected-flag",
        receivedToken,
      };
    }
    index += 1;
  }
  return undefined;
}

function formatInvalidValueFlagError(details: InvalidValueFlagDetails): string {
  if (details.reason === "unexpected-flag" && details.receivedToken) {
    return `Flag \`${details.flag}\` requires a value, but received \`${details.receivedToken}\` instead. Pass a non-flag value immediately after \`${details.flag}\`.`;
  }
  return `Flag \`${details.flag}\` requires a value immediately after it. Pass a non-flag token like \`${details.flag} demo\`.`;
}

function hasFlagToken(args: string[], flag: string): boolean {
  return args.some((token) => token === flag || token.startsWith(`${flag}=`));
}

function normalizeComparableUrl(url: string): string | undefined {
  const normalizedUrl = url.trim();
  if (normalizedUrl.length === 0) {
    return undefined;
  }
  try {
    const parsedUrl = new URL(normalizedUrl);
    parsedUrl.hash = "";
    return parsedUrl.toString();
  } catch {
    return undefined;
  }
}

function normalizeTabSelectionValue(value: string | undefined): string | undefined {
  const normalizedValue = value?.trim();
  return normalizedValue && normalizedValue.length > 0 ? normalizedValue : undefined;
}

function extractTabSelection(tab: {
  index?: number;
  label?: string;
  tabId?: string;
}): Pick<OpenResultTabCorrection, "selectedTab" | "selectionKind"> | undefined {
  const tabId = normalizeTabSelectionValue(tab.tabId);
  if (tabId) {
    return { selectedTab: tabId, selectionKind: "tabId" };
  }
  const label = normalizeTabSelectionValue(tab.label);
  if (label) {
    return { selectedTab: label, selectionKind: "label" };
  }
  if (hasRuntimeType(tab.index, "number") && Number.isInteger(tab.index) && tab.index >= 0) {
    return { selectedTab: String(tab.index), selectionKind: "index" };
  }
  return undefined;
}

function parseComparableNavigationUrl(url: string): URL | undefined {
  try {
    return new URL(url);
  } catch {
    try {
      return new URL(`https://${url}`);
    } catch {
      return undefined;
    }
  }
}

export function getDefaultHeadlessCompatUserAgent(
  platform: NodeJS.Platform = process.platform,
): string {
  return (
    DEFAULT_HEADLESS_COMPAT_USER_AGENT_BY_PLATFORM[platform] ?? FALLBACK_HEADLESS_COMPAT_USER_AGENT
  );
}

function hasExplicitBrowserIdentityFlag(args: string[]): boolean {
  return ["--user-agent", "--args", "--cdp", "--provider", "-p"].some((flag) =>
    hasFlagToken(args, flag),
  );
}

function hasBrowserIdentityEnv(env: NodeJS.ProcessEnv): boolean {
  return (
    env.AGENT_BROWSER_USER_AGENT !== undefined ||
    env.AGENT_BROWSER_ARGS !== undefined ||
    env.AGENT_BROWSER_CDP !== undefined ||
    env.AGENT_BROWSER_PROVIDER !== undefined
  );
}

function usesVisibleOrAttachedBrowser(args: string[], env: NodeJS.ProcessEnv): boolean {
  return (
    (getBooleanFlagValue(args, "--headed") ?? isUpstreamEnvFlagEnabled(env.AGENT_BROWSER_HEADED)) ||
    (getBooleanFlagValue(args, "--auto-connect") ??
      isUpstreamEnvFlagEnabled(env.AGENT_BROWSER_AUTO_CONNECT))
  );
}

export function canUseHeadlessCompatibilityUserAgent(
  args: string[],
  env: NodeJS.ProcessEnv = getAgentBrowserProcessEnvironment(),
): boolean {
  if (hasExplicitBrowserIdentityFlag(args) || hasBrowserIdentityEnv(env)) return false;
  if (usesVisibleOrAttachedBrowser(args, env)) return false;
  const engine =
    scanUpstreamGlobalFlagOccurrences(args, "--engine").at(-1)?.value ?? env.AGENT_BROWSER_ENGINE;
  return !engine || engine === "chrome";
}

function getCompatibilityWorkaround(
  args: string[],
  commandInfo: CommandInfo,
): CompatibilityWorkaround | undefined {
  if (
    !commandInfo.command ||
    !isOpenNavigationCommand(commandInfo.command) ||
    !commandInfo.subcommand ||
    !canUseHeadlessCompatibilityUserAgent(args)
  )
    return undefined;
  const parsedTargetUrl = parseComparableNavigationUrl(commandInfo.subcommand);
  if (!parsedTargetUrl || !["http:", "https:"].includes(parsedTargetUrl.protocol)) return undefined;
  const hostname = parsedTargetUrl.hostname.toLowerCase();
  if (hostname === CLOUDFLARE_HEADLESS_COMPAT_HOST) {
    return {
      id: "cloudflare-headless-user-agent",
      reason:
        "Cloudflare Dashboard challenges the default headless Chrome user agent; inject a normal Chrome user agent so authenticated headless browsing reaches the dashboard instead of Turnstile.",
    };
  }
  if (!OPENAI_HEADLESS_COMPAT_HOSTS.has(hostname)) return undefined;
  return {
    id: "chatgpt-headless-user-agent",
    reason:
      "OpenAI web properties currently challenge the default headless Chrome user agent; inject a normal Chrome user agent to preserve the default headless workflow without requiring headed mode or auto-connect.",
  };
}

function stripExplicitSessionArgs(args: string[]): string[] {
  const sessionTokenIndexes = new Set<number>();
  for (const occurrence of scanUpstreamGlobalFlagOccurrences(args, "--session")) {
    sessionTokenIndexes.add(occurrence.index);
    sessionTokenIndexes.add(occurrence.index + 1);
  }
  return args.filter((_token, index) => !sessionTokenIndexes.has(index));
}

function stripExplicitNamespaceArgs(args: string[]): string[] {
  const namespaceTokenIndexes = new Set<number>();
  for (const occurrence of scanUpstreamGlobalFlagOccurrences(args, "--namespace")) {
    namespaceTokenIndexes.add(occurrence.index);
    namespaceTokenIndexes.add(occurrence.index + 1);
  }
  return args.filter((_token, index) => !namespaceTokenIndexes.has(index));
}

export function getStartupScopedFlags(args: string[]): string[] {
  return LAUNCH_SCOPED_FLAG_DEFINITIONS.map((definition) => definition.flag).filter((flag) =>
    hasLaunchScopedFlagToken(args, flag),
  );
}

export interface ExecutionPlanOptions {
  freshSessionName: string;
  managedSessionActive: boolean;
  managedSessionCompatibilityWorkaround?: CompatibilityWorkaround;
  managedSessionName: string;
  managedSessionNamespace?: string;
  sessionMode: SessionMode;
}

interface ExecutionArgsAnalysis {
  args: string[];
  commandInfo: CommandInfo;
  commandNeedsManagedSession: boolean;
  explicitNamespace: string | undefined;
  explicitNamespacePresent: boolean;
  explicitSessionName: string | undefined;
  managedSessionNamespace: string | undefined;
  plainTextInspection: boolean;
  startupScopedFlags: string[];
}

interface SessionTargeting {
  argsToAppend: string[];
  compatibilityWorkaround: CompatibilityWorkaround | undefined;
  managedSessionName: string | undefined;
  namespace: string | undefined;
  recoveryHint: SessionRecoveryHint | undefined;
  sessionName: string | undefined;
  usedImplicitSession: boolean;
  validationError: string | undefined;
}

const LAUNCH_SCOPED_RECOVERY_REASON = `Launch-scoped flags (${LAUNCH_SCOPED_FLAG_LABEL}) need a fresh upstream launch once the extension-managed session is already active.`;

function analyzeExecutionArgs(
  args: string[],
  options: ExecutionPlanOptions,
): ExecutionArgsAnalysis {
  const explicitNamespacePresent =
    scanUpstreamGlobalFlagOccurrences(args, "--namespace").length > 0;
  const explicitNamespace = extractExplicitNamespace(args);
  const managedSessionNamespace = canonicalizeAgentBrowserNamespace(
    options.managedSessionNamespace,
  );
  const startupScopedFlags = getStartupScopedFlags(args).filter(
    (flag) =>
      !(
        flag === "--namespace" &&
        explicitNamespacePresent &&
        explicitNamespace === managedSessionNamespace
      ),
  );
  const plainTextInspection = isPlainTextInspectionArgs(args);
  const argvDescriptor = parseArgvDescriptor(args);
  return {
    args,
    commandInfo: argvDescriptor.commandInfo,
    commandNeedsManagedSession: !plainTextInspection && needsManagedSession(argvDescriptor),
    explicitNamespace,
    explicitNamespacePresent,
    explicitSessionName: extractExplicitSessionName(args),
    managedSessionNamespace,
    plainTextInspection,
    startupScopedFlags,
  };
}

function rejectedExecutionPlan(effectiveArgs: string[], validationError: string): ExecutionPlan {
  return {
    commandInfo: {},
    effectiveArgs,
    plainTextInspection: false,
    startupScopedFlags: [],
    usedImplicitSession: false,
    validationError,
  };
}

function getArgumentRejectionPlan(
  args: string[],
  effectiveArgs: string[],
): ExecutionPlan | undefined {
  const invalidValueFlag = getInvalidValueFlagDetails(args);
  if (invalidValueFlag) {
    return {
      commandInfo: {},
      effectiveArgs,
      invalidValueFlag,
      plainTextInspection: false,
      startupScopedFlags: [],
      usedImplicitSession: false,
      validationError: formatInvalidValueFlagError(invalidValueFlag),
    };
  }
  const unsupportedIdentityAssignment = getUnsupportedLeadingIdentityAssignment(args);
  if (unsupportedIdentityAssignment) {
    return rejectedExecutionPlan(
      effectiveArgs,
      `${unsupportedIdentityAssignment}=... is not supported by agent-browser ${TARGET_AGENT_BROWSER_VERSION}. Pass ${unsupportedIdentityAssignment} and its value as separate arguments.`,
    );
  }
  const repeatedFlag = (["--session", "--namespace"] as const).find(
    (flag) => countExplicitGlobalFlags(args, flag) > 1,
  );
  if (!repeatedFlag) return undefined;
  return rejectedExecutionPlan(
    effectiveArgs,
    `Multiple ${repeatedFlag} flags are not supported. Pass a single ${repeatedFlag} value; upstream uses the last occurrence while this wrapper would otherwise mis-attribute managed-session ownership.`,
  );
}

function buildFreshSessionRecoveryHint(
  recoveryArgs: string[],
  reason: string,
): SessionRecoveryHint {
  return {
    exampleArgs: recoveryArgs,
    exampleParams: { args: recoveryArgs, session_mode: "fresh" },
    reason,
    recommendedSessionMode: "fresh",
  };
}

function getInitialSessionNamespace(analysis: ExecutionArgsAnalysis): string | undefined {
  const { args, explicitNamespace, explicitNamespacePresent, explicitSessionName } = analysis;
  if (explicitSessionName && !isWrapperManagedSessionName(explicitSessionName)) {
    return resolveAgentBrowserNamespace(
      args,
      getAgentBrowserProcessEnvironment().AGENT_BROWSER_NAMESPACE,
    );
  }
  return explicitNamespacePresent ? (explicitNamespace ?? "") : undefined;
}

function targetImplicitManagedSession(
  analysis: ExecutionArgsAnalysis,
  options: ExecutionPlanOptions,
  effectiveArgs: string[],
  targeting: SessionTargeting,
): void {
  const { args, startupScopedFlags } = analysis;
  if (options.managedSessionActive && startupScopedFlags.length > 0) {
    targeting.recoveryHint = buildFreshSessionRecoveryHint(args, LAUNCH_SCOPED_RECOVERY_REASON);
    targeting.validationError = [
      `The current extension-managed agent-browser session is already running, so launch-scoped flags ${startupScopedFlags.join(", ")} would be ignored by upstream agent-browser.`,
      'Retry this call with `session_mode: "fresh"` to force a fresh upstream launch, or pass an explicit `--session ...` if you want to name the new session yourself.',
    ].join(" ");
    return;
  }
  targeting.namespace = analysis.explicitNamespacePresent
    ? (analysis.explicitNamespace ?? "")
    : analysis.managedSessionNamespace;
  targetManagedSession(analysis, effectiveArgs, targeting, options.managedSessionName);
  targeting.usedImplicitSession = true;
}

function targetManagedSession(
  analysis: ExecutionArgsAnalysis,
  effectiveArgs: string[],
  targeting: SessionTargeting,
  sessionName: string,
): void {
  if (targeting.namespace !== undefined) effectiveArgs.push("--namespace", targeting.namespace);
  effectiveArgs.push("--session", sessionName);
  if (analysis.explicitNamespacePresent)
    targeting.argsToAppend = stripExplicitNamespaceArgs(analysis.args);
  targeting.managedSessionName = sessionName;
  targeting.sessionName = sessionName;
}

function shouldCreateFreshManagedSession(
  analysis: ExecutionArgsAnalysis,
  options: ExecutionPlanOptions,
): boolean {
  const { command } = analysis.commandInfo;
  return (
    !analysis.explicitSessionName &&
    options.sessionMode === "fresh" &&
    command !== undefined &&
    !isCloseCommand(command) &&
    analysis.commandNeedsManagedSession
  );
}

function targetsActiveManagedSession(
  options: ExecutionPlanOptions,
  targeting: SessionTargeting,
): boolean {
  if (!options.managedSessionActive || !targeting.sessionName) return false;
  return (
    getAgentBrowserSessionIdentityKey(targeting.sessionName, targeting.namespace) ===
    getAgentBrowserSessionIdentityKey(options.managedSessionName, options.managedSessionNamespace)
  );
}

function getFreshSessionRecoveryArgs(analysis: ExecutionArgsAnalysis): string[] {
  return analysis.explicitSessionName ? stripExplicitSessionArgs(analysis.args) : analysis.args;
}

function rejectLaunchScopedFlagsForActiveSession(
  analysis: ExecutionArgsAnalysis,
  targeting: SessionTargeting,
): void {
  const { startupScopedFlags } = analysis;
  if (startupScopedFlags.length === 0 || isCloseCommand(analysis.commandInfo.command)) return;
  if (targeting.validationError) return;
  targeting.recoveryHint = buildFreshSessionRecoveryHint(
    getFreshSessionRecoveryArgs(analysis),
    LAUNCH_SCOPED_RECOVERY_REASON,
  );
  targeting.validationError = [
    `The current extension-managed agent-browser session is already running, so launch-scoped flags ${startupScopedFlags.join(", ")} would replace or be ignored by upstream agent-browser.`,
    analysis.explicitSessionName
      ? 'Remove the explicit `--session` and retry with `session_mode: "fresh"` to force a fresh upstream launch.'
      : 'Retry this call with `session_mode: "fresh"` to force a fresh upstream launch.',
  ].join(" ");
}

function reconcileActiveSessionCompatibility(
  analysis: ExecutionArgsAnalysis,
  options: ExecutionPlanOptions,
  targeting: SessionTargeting,
  requestedCompatibilityWorkaround: CompatibilityWorkaround | undefined,
): void {
  if (!canUseHeadlessCompatibilityUserAgent(analysis.args)) return;
  if (
    !requestedCompatibilityWorkaround ||
    options.managedSessionCompatibilityWorkaround ||
    targeting.validationError
  ) {
    targeting.compatibilityWorkaround =
      requestedCompatibilityWorkaround ?? options.managedSessionCompatibilityWorkaround;
    return;
  }
  targeting.compatibilityWorkaround = undefined;
  targeting.recoveryHint = buildFreshSessionRecoveryHint(
    getFreshSessionRecoveryArgs(analysis),
    "The requested site compatibility user agent is launch-scoped and needs a fresh browser session.",
  );
  targeting.validationError = analysis.explicitSessionName
    ? 'The current extension-managed agent-browser session is already running without the user agent required by this site. Remove the explicit `--session` and retry with `session_mode: "fresh"` so the compatibility user agent is applied at launch.'
    : 'The current extension-managed agent-browser session is already running without the user agent required by this site. Retry this call with `session_mode: "fresh"` so the compatibility user agent is applied at launch.';
}

function buildSessionExecutionPlan(
  analysis: ExecutionArgsAnalysis,
  options: ExecutionPlanOptions,
  effectiveArgs: string[],
): ExecutionPlan {
  const { args, explicitNamespacePresent, explicitSessionName } = analysis;
  const requestedCompatibilityWorkaround = getCompatibilityWorkaround(args, analysis.commandInfo);
  const targeting: SessionTargeting = {
    argsToAppend: args,
    compatibilityWorkaround: requestedCompatibilityWorkaround,
    managedSessionName: undefined,
    namespace: getInitialSessionNamespace(analysis),
    recoveryHint: undefined,
    sessionName: explicitSessionName,
    usedImplicitSession: false,
    validationError: undefined,
  };
  if (explicitSessionName && explicitNamespacePresent) {
    effectiveArgs.push("--namespace", analysis.explicitNamespace ?? "");
    targeting.argsToAppend = stripExplicitNamespaceArgs(args);
  }
  if (
    !explicitSessionName &&
    options.sessionMode === "auto" &&
    analysis.commandNeedsManagedSession
  ) {
    targetImplicitManagedSession(analysis, options, effectiveArgs, targeting);
  } else if (shouldCreateFreshManagedSession(analysis, options)) {
    targetManagedSession(analysis, effectiveArgs, targeting, options.freshSessionName);
  }
  const targetsActiveSession = targetsActiveManagedSession(options, targeting);
  if (targetsActiveSession) {
    rejectLaunchScopedFlagsForActiveSession(analysis, targeting);
    reconcileActiveSessionCompatibility(
      analysis,
      options,
      targeting,
      requestedCompatibilityWorkaround,
    );
  }
  if (targeting.compatibilityWorkaround && !targetsActiveSession) {
    effectiveArgs.push("--user-agent", getDefaultHeadlessCompatUserAgent());
  }
  effectiveArgs.push(...targeting.argsToAppend);
  return {
    commandInfo: analysis.commandInfo,
    compatibilityWorkaround: targeting.compatibilityWorkaround,
    effectiveArgs,
    managedSessionName: targeting.managedSessionName,
    namespace: targeting.namespace,
    plainTextInspection: analysis.plainTextInspection,
    recoveryHint: targeting.recoveryHint,
    sessionName: targeting.sessionName,
    startupScopedFlags: analysis.startupScopedFlags,
    usedImplicitSession: targeting.usedImplicitSession,
    validationError: targeting.validationError,
  };
}

function getInitialEffectiveArgs(args: string[], plainTextInspection: boolean): string[] {
  if (plainTextInspection) return [...args];
  return args.includes("--json") ? [] : ["--json"];
}

export function buildExecutionPlan(args: string[], options: ExecutionPlanOptions): ExecutionPlan {
  const analysis = analyzeExecutionArgs(args, options);
  const { plainTextInspection } = analysis;
  const effectiveArgs = getInitialEffectiveArgs(args, plainTextInspection);
  if (plainTextInspection) {
    return {
      commandInfo: analysis.commandInfo,
      effectiveArgs,
      namespace: analysis.explicitNamespacePresent ? (analysis.explicitNamespace ?? "") : undefined,
      plainTextInspection,
      startupScopedFlags: analysis.startupScopedFlags,
      usedImplicitSession: false,
    };
  }
  return (
    getArgumentRejectionPlan(args, effectiveArgs) ??
    buildSessionExecutionPlan(analysis, options, effectiveArgs)
  );
}

export function chooseOpenResultTabCorrection(options: {
  activeTabIndex?: number;
  tabs: Array<{
    active?: boolean;
    index?: number;
    label?: string;
    tabId?: string;
    title?: string;
    url?: string;
  }>;
  targetTitle?: string;
  targetUrl?: string;
}): OpenResultTabCorrection | undefined {
  const normalizedTargetUrl = hasRuntimeType(options.targetUrl, "string")
    ? normalizeComparableUrl(options.targetUrl)
    : undefined;
  if (!normalizedTargetUrl) {
    return undefined;
  }

  const tabsWithIndices = options.tabs.map((tab, index) => ({
    ...tab,
    index: hasRuntimeType(tab.index, "number") ? tab.index : index,
    label: normalizeTabSelectionValue(tab.label),
    tabId: normalizeTabSelectionValue(tab.tabId),
  }));
  const activeTab =
    tabsWithIndices.find((tab) => tab.active === true) ??
    (hasRuntimeType(options.activeTabIndex, "number")
      ? tabsWithIndices.find((tab) => tab.index === options.activeTabIndex)
      : undefined);
  if (activeTab && normalizeComparableUrl(activeTab.url ?? "") === normalizedTargetUrl) {
    return undefined;
  }

  const matchingTabs = tabsWithIndices.filter(
    (tab) => normalizeComparableUrl(tab.url ?? "") === normalizedTargetUrl,
  );
  if (matchingTabs.length === 0) {
    return undefined;
  }
  const trimmedTargetTitle = hasRuntimeType(options.targetTitle, "string")
    ? options.targetTitle.trim()
    : "";
  const titledMatch =
    trimmedTargetTitle.length === 0
      ? undefined
      : matchingTabs.find(
          (tab) => hasRuntimeType(tab.title, "string") && tab.title.trim() === trimmedTargetTitle,
        );
  const selectedTab = titledMatch ?? matchingTabs[0];
  const tabSelection = extractTabSelection(selectedTab);
  return tabSelection
    ? {
        ...tabSelection,
        targetTitle: trimmedTargetTitle.length > 0 ? trimmedTargetTitle : undefined,
        targetUrl: normalizedTargetUrl,
      }
    : undefined;
}
