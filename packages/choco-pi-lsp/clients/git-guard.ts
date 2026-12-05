import { arr, bool, compile, map, obj, opt, str } from "@earendil-works/pi-schema";
import { stat } from "node:fs/promises";
import * as path from "node:path";
import {
  finite,
  hasErrorCode,
  isObjectRecord,
  isString,
  isStringArray,
  type LspBoundaryValue,
} from "./runtime-guards.ts";
import type { CacheManager } from "./cache-manager.ts";
import type { InlineBlockerRecord, RuntimeCoordinator } from "./runtime-coordinator.ts";
import { findIgnoredProjectFiles } from "./file-utils.ts";
import { tokenizeShellCommand } from "./bash-file-access.ts";
import { logLatency } from "./latency-logger.ts";
import { normalizeMapKey } from "./path-utils.ts";
import type { RuntimeGuard, RuntimeValue } from "../tools/runtime-values.ts";
import {
  advisoryFileHashAsync,
  advisoryPathKey,
  MAX_ADVISORY_AFFECTED_FILES,
  snapshotAdvisoryProvenance,
  snapshotAdvisoryProvenanceAsync,
  type AdvisoryProvenance,
} from "./advisory-provenance.ts";

const TurnEndFindingsCacheSchema = obj(
  {
    content: str(),
    hasBlockers: bool(),
    affectedFiles: arr(str()),
    sessionId: str(),
    projectSeqStart: finite(),
    projectSeqEnd: finite(),
    fileSeqByPath: map(finite()),
    fileContentHashes: map(str()),
    affectedFilesTruncated: opt(bool()),
    blockingFiles: opt(arr(str())),
  },
  { open: true },
);
export const isTurnEndFindingsCache: RuntimeGuard<TurnEndFindingsCache> = compile(
  TurnEndFindingsCacheSchema,
).check;

export interface TurnEndFindingsCache {
  content: string;
  hasBlockers: boolean;
  affectedFiles: string[];
  sessionId: string;
  projectSeqStart: number;
  projectSeqEnd: number;
  fileSeqByPath: Record<string, number>;
  fileContentHashes: Record<string, string>;
  affectedFilesTruncated?: boolean;
  blockingFiles?: string[];
  consumed?: boolean;
  testFailures?: boolean;
  testFailureContent?: string;
  testFailureFiles?: string[];
  blockerContent?: string;
  provenance?: AdvisoryProvenance;
}

type GuardDecision = {
  block: boolean;
  unknown?: boolean;
  reason?: string;
};

function resolveGuardPath(filePath: string, cwd: string): string {
  return path.resolve(cwd, filePath);
}

function guardPathKey(filePath: string, cwd: string): string {
  return advisoryPathKey(filePath, cwd);
}

async function currentFileFingerprint(filePath: string): Promise<string> {
  try {
    await stat(filePath);
  } catch (err) {
    const code = hasErrorCode(err) ? err.code : undefined;
    return code === "ENOENT" ? "missing" : `unreadable:${code ?? "unknown"}`;
  }
  return advisoryFileHashAsync(filePath);
}

function capAffectedFiles(files: string[], cwd: string) {
  const unique = [...new Set(files.map((file) => resolveGuardPath(file, cwd)))];
  return {
    files: unique.slice(0, MAX_ADVISORY_AFFECTED_FILES),
    truncated: unique.length > MAX_ADVISORY_AFFECTED_FILES,
  };
}

function hasCompleteBlockingProvenance(
  blockerContent: string | undefined,
  blockingFiles: string[] | undefined,
  cwd: string,
): blockingFiles is string[] {
  if (!blockerContent || !blockingFiles || blockingFiles.length === 0) return false;
  if (blockingFiles.some((file) => file.trim().length === 0)) return false;
  const provenanceKeys = blockingFiles.map((file) => guardPathKey(file, cwd));
  if (new Set(provenanceKeys).size !== provenanceKeys.length) return false;
  const blockerKeys = blockerContent.split("\n").map((line) => {
    const separator = line.indexOf(": ");
    if (separator <= 0) return undefined;
    const file = line.slice(0, separator).trim();
    return file.length > 0 ? guardPathKey(file, cwd) : undefined;
  });
  if (!isStringArray(blockerKeys)) return false;
  const uniqueBlockerKeys = new Set(blockerKeys);
  return (
    uniqueBlockerKeys.size === blockerKeys.length &&
    uniqueBlockerKeys.size === provenanceKeys.length &&
    [...uniqueBlockerKeys].every((key) => provenanceKeys.includes(key))
  );
}

function getShellCommand(input: LspBoundaryValue): string {
  if (!isObjectRecord(input)) return "";
  const { command, cmd } = input;
  if (isString(command) && command.trim()) return command;
  if (isString(cmd) && cmd.trim()) return cmd;
  if (isString(command)) return command;
  return "";
}

function executableName(value: string): string {
  const normalized = value.replace(/\\/g, "/");
  let name = (normalized.slice(normalized.lastIndexOf("/") + 1) ?? "").toLowerCase();
  return name.replace(/\.(?:exe|com|bat|cmd)$/i, "");
}

function isShellWrapper(value: string): boolean {
  return new Set(["sh", "bash", "dash", "zsh", "ash", "cmd", "pwsh", "powershell"]).has(
    executableName(value),
  );
}

function isGitExecutable(value: string): boolean {
  return new Set(["git", "git.exe", "git.cmd", "git.bat"]).has(executableName(value));
}

const COMMAND_STRING_WRAPPERS = new Set(["busybox", "toybox", "nix-shell"]);

function isCommandStringWrapper(value: string): boolean {
  return COMMAND_STRING_WRAPPERS.has(executableName(value));
}

type QuoteKind = "single" | "double";

const OPENING_QUOTES = new Map<string, QuoteKind>([
  ["'", "single"],
  ['"', "double"],
]);

const CLOSING_QUOTE_CHAR = { single: "'", double: '"' } satisfies Record<QuoteKind, string>;

interface QuoteScan {
  quote: QuoteKind | undefined;
  escaped: boolean;
}

function advanceInsideQuotes(scan: QuoteScan, ch: string): void {
  if (scan.quote === "single") {
    if (ch === "'") scan.quote = undefined;
    return;
  }
  if (scan.escaped) scan.escaped = false;
  else if (ch === "\\") scan.escaped = true;
  else if (ch === '"') scan.quote = undefined;
}

function ifsExpansionAt(command: string, index: number): string | undefined {
  const rest = command.slice(index);
  return /^\$\{IFS[^}]*\}/.exec(rest)?.[0] ?? /^\$IFS(?:\$[0-9]+)?/.exec(rest)?.[0];
}

function replaceIfsExpansions(command: string): string {
  let result = "";
  const scan: QuoteScan = { quote: undefined, escaped: false };
  for (let i = 0; i < command.length; i++) {
    const ch = command.charAt(i);
    if (scan.quote) {
      result += ch;
      advanceInsideQuotes(scan, ch);
      continue;
    }
    const opening = OPENING_QUOTES.get(ch);
    if (opening) {
      scan.quote = opening;
      result += ch;
      continue;
    }
    const ifs = ifsExpansionAt(command, i);
    if (ifs) {
      result += " ";
      i += ifs.length - 1;
      continue;
    }
    result += ch;
  }
  return result;
}

function quoteAfter(quote: QuoteKind | undefined, ch: string): QuoteKind | undefined {
  if (!quote) return OPENING_QUOTES.get(ch);
  return CLOSING_QUOTE_CHAR[quote] === ch ? undefined : quote;
}

function collapseUnquotedWhitespace(text: string): string {
  let collapsed = "";
  let pendingSpace = false;
  let quote: QuoteKind | undefined;
  for (const ch of text) {
    if (!quote && /\s/.test(ch)) {
      pendingSpace = collapsed.length > 0;
      continue;
    }
    if (pendingSpace) collapsed += " ";
    pendingSpace = false;
    collapsed += ch;
    quote = quoteAfter(quote, ch);
  }
  return collapsed.trim();
}

function canonicalizeGuardCommand(command: string): string {
  return collapseUnquotedWhitespace(replaceIfsExpansions(command));
}

function normalizeGuardVerbToken(value: string): string {
  return value
    .replace(/\\(?=[A-Za-z0-9_])/g, "")
    .replace(/`(?=.)/g, "")
    .replace(/\^(?=.)/g, "");
}

function expandGuardVerbToken(value: string): string[] {
  return normalizeGuardVerbToken(value).trim().split(/\s+/).filter(Boolean);
}

function consumesQuotedOrEscaped(scan: QuoteScan, ch: string): boolean {
  if (scan.quote === "single") {
    if (ch === "'") scan.quote = undefined;
    return true;
  }
  if (scan.quote === "double" && ch === '"') {
    scan.quote = undefined;
    return true;
  }
  if (scan.escaped) {
    scan.escaped = false;
    return true;
  }
  if (ch === "\\") {
    scan.escaped = true;
    return true;
  }
  const opening = OPENING_QUOTES.get(ch);
  if (opening) scan.quote = opening;
  return opening !== undefined;
}

interface Substitution {
  body: string;
  end: number;
}

function delimitedSubstitutionBody(
  command: string,
  start: number,
  opener: string,
  closer: string,
): Substitution | undefined {
  let depth = 1;
  const scan: QuoteScan = { quote: undefined, escaped: false };
  for (let i = start + opener.length; i < command.length; i++) {
    if (consumesQuotedOrEscaped(scan, command.charAt(i))) continue;
    if (command.startsWith(opener, i)) {
      depth += 1;
      i += opener.length - 1;
      continue;
    }
    if (command.startsWith(closer, i) && --depth === 0) {
      return { body: command.slice(start + opener.length, i), end: i };
    }
  }
  return undefined;
}

const SUBSTITUTION_OPENERS = ["$(", "<(", ">("];

function substitutionAt(command: string, index: number): Substitution | undefined {
  const opener = SUBSTITUTION_OPENERS.find((candidate) => command.startsWith(candidate, index));
  if (opener) return delimitedSubstitutionBody(command, index, opener, ")");
  if (command.charAt(index) !== "`") return undefined;
  const end = command.indexOf("`", index + 1);
  return { body: command.slice(index + 1, end), end };
}

function segmentsContainCommitOrPush(canonicalCommand: string, depth: number): boolean {
  return tokenizeShellCommand(canonicalCommand).some((segment) =>
    containsCommitOrPush(segment.tokens, depth),
  );
}

function substitutionIsGuarded(body: string, depth: number): boolean {
  const nested = canonicalizeGuardCommand(body);
  return containsGuardedSubstitution(nested, depth) || segmentsContainCommitOrPush(nested, depth);
}

function containsGuardedSubstitution(command: string, depth: number): boolean {
  if (depth > 3) return false;
  const scan: QuoteScan = { quote: undefined, escaped: false };
  for (let i = 0; i < command.length; i++) {
    if (consumesQuotedOrEscaped(scan, command.charAt(i))) continue;
    const substitution = substitutionAt(command, i);
    if (!substitution || substitution.end < 0) continue;
    if (substitutionIsGuarded(substitution.body, depth + 1)) return true;
    i = substitution.end;
  }
  return false;
}

const TEXT_ONLY_COMMANDS = new Set(["echo", "printf", "grep"]);
const GUARDED_GIT_VERBS = new Set(["commit", "push"]);
const GIT_INFO_OPTIONS = new Set(["--help", "-h", "--version", "-v", "-V"]);
const GIT_ATTACHED_VALUE_OPTIONS = ["-C", "-c"];
const GIT_INLINE_VALUE_OPTIONS = [
  "--config-env",
  "--git-dir",
  "--work-tree",
  "--exec-path",
  "--namespace",
];
const GIT_SEPARATE_VALUE_OPTIONS = new Set([
  ...GIT_ATTACHED_VALUE_OPTIONS,
  ...GIT_INLINE_VALUE_OPTIONS,
]);
const SHELL_COMMAND_SWITCHES = new Set([
  "-c",
  "--run",
  "-lc",
  "/c",
  "-command",
  "-command:",
  "-encodedcommand",
]);

function withoutEnvAssignments(tokens: string[]): string[] {
  const commandStart = tokens.findIndex((token) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(token));
  return commandStart < 0 ? [] : tokens.slice(commandStart);
}

function withExpandedHead(tokens: string[]): string[] {
  const expandedHead = expandGuardVerbToken(tokens[0] ?? "");
  return expandedHead.length > 1 ? [...expandedHead, ...tokens.slice(1)] : tokens;
}

function runSwitchCommand(commandTokens: string[]): string | undefined {
  const runIndex = commandTokens.slice(1).findIndex((token) => token.toLowerCase() === "--run");
  if (runIndex < 0 || runIndex + 1 >= commandTokens.length) return undefined;
  return commandTokens.slice(runIndex + 2).join(" ");
}

function gitOptionWidth(option: string): number {
  const attachedValue = GIT_ATTACHED_VALUE_OPTIONS.some(
    (prefix) => option.startsWith(prefix) && option.length > prefix.length,
  );
  const inlineValue = GIT_INLINE_VALUE_OPTIONS.some((prefix) => option.startsWith(`${prefix}=`));
  if (attachedValue || inlineValue) return 1;
  return GIT_SEPARATE_VALUE_OPTIONS.has(option) ? 2 : 1;
}

function gitVerbIsCommitOrPush(gitTokens: string[]): boolean {
  let i = 1;
  while (i < gitTokens.length && gitTokens[i].startsWith("-")) {
    const option = gitTokens[i];
    if (GIT_INFO_OPTIONS.has(option)) return false;
    if (option === "--") return GUARDED_GIT_VERBS.has(gitTokens[i + 1] ?? "");
    i += gitOptionWidth(option);
  }
  const verbs = expandGuardVerbToken(gitTokens[i] ?? "");
  return verbs.length === 1 && GUARDED_GIT_VERBS.has(verbs[0] ?? "");
}

function unknownWrapperCommand(commandTokens: string[]): string | undefined {
  const unknownSwitchIndex = commandTokens
    .slice(1)
    .findIndex((token) => (token.startsWith("-") || token.startsWith("/")) && token.length > 1);
  if (unknownSwitchIndex < 0) return undefined;
  const commandIndex = unknownSwitchIndex + 2;
  if (commandIndex >= commandTokens.length) return undefined;
  return commandTokens.slice(commandIndex).join(" ");
}

function isShellCommandSwitch(token: string): boolean {
  return SHELL_COMMAND_SWITCHES.has(token) || (/^-[^-]*c$/.test(token) && !token.startsWith("--"));
}

function shellWrapperCommand(commandTokens: string[]): string | undefined {
  const lower = commandTokens.slice(1).map((token) => token.toLowerCase());
  const switchIndex = lower.findIndex(isShellCommandSwitch);
  if (switchIndex < 0 || switchIndex + 1 >= commandTokens.length) return undefined;
  if (lower[switchIndex] === "-encodedcommand") return undefined;
  let commandIndex = switchIndex + 2;
  if (commandTokens[commandIndex] === "--") commandIndex += 1;
  return commandTokens.slice(commandIndex).join(" ");
}

function wrappedCommand(commandTokens: string[]): string | undefined {
  const head = commandTokens[0] ?? "";
  if (isShellWrapper(head) || isCommandStringWrapper(head)) {
    return shellWrapperCommand(commandTokens);
  }
  return unknownWrapperCommand(commandTokens);
}

function containsCommitOrPush(tokens: string[], depth: number): boolean {
  if (depth > 3 || tokens.length === 0) return false;
  const commandTokens = withExpandedHead(withoutEnvAssignments(tokens));
  if (commandTokens.length === 0) return false;
  const head = commandTokens[0] ?? "";
  const runCommand = isCommandStringWrapper(head) ? runSwitchCommand(commandTokens) : undefined;
  if (runCommand !== undefined) {
    return segmentsContainCommitOrPush(canonicalizeGuardCommand(runCommand), depth + 1);
  }
  if (TEXT_ONLY_COMMANDS.has(executableName(head))) return false;
  const gitIndex = commandTokens.findIndex((token) => isGitExecutable(token));
  if (gitIndex > 0) return true;
  if (gitIndex === 0) return gitVerbIsCommitOrPush(commandTokens);
  const nestedCommand = wrappedCommand(commandTokens);
  if (nestedCommand === undefined) return false;
  return segmentsContainCommitOrPush(canonicalizeGuardCommand(nestedCommand), depth + 1);
}

export function isGitCommitOrPushAttempt(toolName: string, input: LspBoundaryValue): boolean {
  if (toolName !== "bash") return false;
  const command = getShellCommand(input);
  if (!command) return false;
  const canonical = canonicalizeGuardCommand(command);
  if (containsGuardedSubstitution(canonical, 0)) return true;
  return tokenizeShellCommand(canonical).some((segment) => containsCommitOrPush(segment.tokens, 0));
}

const TURN_END_FINDINGS = "turn-end-findings";

const findingsCacheChains = new Map<string, Promise<void>>();

export function withFindingsCacheLock<T>(
  cwd: string,
  scanner: string,
  task: () => Promise<T>,
): Promise<T> {
  const key = `${normalizeMapKey(path.resolve(cwd))}\u0000${scanner}`;
  const run = (findingsCacheChains.get(key) ?? Promise.resolve()).then(task);
  const settled = run
    .then(() => {})
    .catch(() => {})
    .finally(() => {
      if (findingsCacheChains.get(key) === settled) findingsCacheChains.delete(key);
    });
  findingsCacheChains.set(key, settled);
  return run;
}

function cacheRecord(cacheManager: CacheManager, cwd: string): TurnEndFindingsCache | undefined {
  return cacheManager.readCache(TURN_END_FINDINGS, cwd, isTurnEndFindingsCache)?.data;
}

async function cacheRecordAsync(
  cacheManager: CacheManager,
  cwd: string,
): Promise<TurnEndFindingsCache | undefined> {
  return (await cacheManager.readCacheAsync(TURN_END_FINDINGS, cwd, isTurnEndFindingsCache))?.data;
}

function markCacheUnknown(runtime: RuntimeCoordinator, reason: string): void {
  runtime.markGitGuardCacheUnknown(reason);
}

type GuardProvenanceArgs = Parameters<typeof snapshotAdvisoryProvenanceAsync>[0];

interface PreparedGuardRecord {
  readonly capped: { files: string[]; truncated: boolean };
  readonly fileSeqByPath: Record<string, number>;
  readonly provenanceArgs: GuardProvenanceArgs;
}

function prepareGuardRecord(
  runtime: RuntimeCoordinator,
  cwd: string,
  record: TurnEndFindingsCache,
): PreparedGuardRecord {
  const capped = capAffectedFiles(
    Array.isArray(record.affectedFiles) ? record.affectedFiles : [],
    cwd,
  );
  const fileSeqByPath = { ...record.fileSeqByPath };
  for (const file of capped.files) {
    const key = guardPathKey(file, cwd);
    fileSeqByPath[key] ??= runtime.getFileSeq(resolveGuardPath(file, cwd));
  }
  return {
    capped,
    fileSeqByPath,
    provenanceArgs: {
      cwd,
      runtime,
      generation: 0,
      files: capped.files.map((file) => ({ path: file, role: "affected" as const })),
      truncated: capped.truncated,
    },
  };
}

function guardRecordData(
  record: TurnEndFindingsCache,
  cwd: string,
  prepared: PreparedGuardRecord,
  currentProvenance: AdvisoryProvenance,
): TurnEndFindingsCache {
  const fileContentHashes = Object.fromEntries(
    currentProvenance.files.map((file) => [guardPathKey(file.path, cwd), file.sha256]),
  );
  return {
    ...record,
    affectedFiles: prepared.capped.files,
    affectedFilesTruncated: prepared.capped.truncated,
    fileSeqByPath: prepared.fileSeqByPath,
    blockingFiles: Array.isArray(record.blockingFiles)
      ? capAffectedFiles(record.blockingFiles, cwd).files
      : undefined,
    fileContentHashes,
    provenance: record.provenance ?? currentProvenance,
  };
}

function writeGitGuardRecord(
  cacheManager: CacheManager,
  runtime: RuntimeCoordinator,
  cwd: string,
  record: TurnEndFindingsCache,
): boolean {
  const prepared = prepareGuardRecord(runtime, cwd, record);
  const provenance = snapshotAdvisoryProvenance(prepared.provenanceArgs);
  const data = guardRecordData(record, cwd, prepared, provenance);
  try {
    cacheManager.writeCache(TURN_END_FINDINGS, data, cwd);
    runtime.clearGitGuardCacheUnknown();
    return true;
  } catch {
    markCacheUnknown(runtime, "cache_write_failed");
    return false;
  }
}

async function writeHeldGuardRecord(
  cacheManager: CacheManager,
  runtime: RuntimeCoordinator,
  cwd: string,
  record: TurnEndFindingsCache,
  generation: number,
): Promise<boolean> {
  const prepared = prepareGuardRecord(runtime, cwd, record);
  const provenance = await snapshotAdvisoryProvenanceAsync(prepared.provenanceArgs);
  if (!runtime.isCurrentSession(generation)) return false;
  const data = guardRecordData(record, cwd, prepared, provenance);
  try {
    await cacheManager.writeCacheAsync(TURN_END_FINDINGS, data, cwd);
  } catch {
    if (runtime.isCurrentSession(generation)) markCacheUnknown(runtime, "cache_write_failed");
    return false;
  }
  if (!runtime.isCurrentSession(generation)) return false;
  runtime.clearGitGuardCacheUnknown();
  return true;
}

export function updateGitGuardRecordAsync<T extends RuntimeValue>(args: {
  cacheManager: CacheManager;
  runtime: RuntimeCoordinator;
  cwd: string;
  isRecord: RuntimeGuard<T>;
  build: (existing: T | undefined) => TurnEndFindingsCache | undefined;
}): Promise<boolean> {
  const { cacheManager, runtime, cwd } = args;
  const generation = runtime.sessionGeneration;
  return withFindingsCacheLock(cwd, TURN_END_FINDINGS, async () => {
    const existing = (await cacheManager.readCacheAsync(TURN_END_FINDINGS, cwd, args.isRecord))
      ?.data;
    if (!runtime.isCurrentSession(generation)) return false;
    const record = args.build(existing);
    if (!record) return false;
    return writeHeldGuardRecord(cacheManager, runtime, cwd, record, generation);
  });
}

type GitDecisionMetadataValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | GitDecisionMetadataValue[]
  | { [key: string]: GitDecisionMetadataValue };

function logDecision(
  cwd: string,
  decision: "blocked" | "allowed" | "unknown",
  reasonCategory: string,
  metadata: Record<string, GitDecisionMetadataValue> = {},
): void {
  logLatency({
    type: "phase",
    toolName: "git-guard",
    filePath: cwd,
    phase: "decision",
    durationMs: 0,
    result: decision,
    metadata: { decision, reasonCategory, ...metadata },
  });
}

function unknown(cwd: string, reasonCategory: string, metadata = {}): GuardDecision {
  logDecision(cwd, "unknown", reasonCategory, metadata);
  return {
    block: true,
    unknown: true,
    reason: `🔴 COMMIT BLOCKED (--lens-guard): blocker state is unknown (${reasonCategory}). Re-run choco-pi-lsp checks or start a fresh session, then retry.`,
  };
}

interface RetireInlineBlockerArgs {
  runtime: RuntimeCoordinator;
  cacheManager: CacheManager;
  cwd: string;
  filePath: string;
  writeIndex?: number;
  coveredSources: readonly string[];
  lensGuardEnabled: boolean;
}

export function retireInlineBlockerAndResyncGuard(args: RetireInlineBlockerArgs): boolean {
  const retired = args.runtime.retireInlineBlockerOnConfirmedClean(
    args.filePath,
    args.writeIndex,
    args.coveredSources,
  );
  if (!retired) return false;
  args.runtime.updateGitGuardStatus(false, "");
  if (args.lensGuardEnabled) {
    syncGitGuardRecord(args.runtime, args.cacheManager, args.cwd, args.filePath);
  }
  return true;
}

export async function retireInlineBlockerAndResyncGuardAsync(
  args: RetireInlineBlockerArgs,
): Promise<boolean> {
  const { runtime } = args;
  const generation = runtime.sessionGeneration;
  const retired = runtime.retireInlineBlockerOnConfirmedClean(
    args.filePath,
    args.writeIndex,
    args.coveredSources,
  );
  if (!retired) return false;
  await runtime.updateGitGuardStatusAsync(false, "");
  if (!runtime.isCurrentSession(generation)) return true;
  if (args.lensGuardEnabled) {
    await syncGitGuardRecordAsync(runtime, args.cacheManager, args.cwd, args.filePath);
  }
  return true;
}

function guardFileSeqByPath(runtime: RuntimeCoordinator, cwd: string) {
  const entries = runtime.getFileSeqEntries?.() ?? [];
  return Object.fromEntries(entries.map(([filePath, seq]) => [guardPathKey(filePath, cwd), seq]));
}

function untrustedGuardCacheReason(
  runtime: RuntimeCoordinator,
  existing: TurnEndFindingsCache | undefined,
  inspection: string,
  hasInlineBlockers: boolean,
): string | undefined {
  if (hasInlineBlockers) return undefined;
  if (existing && existing.sessionId !== runtime.telemetrySessionId) return "session_mismatch";
  if (!existing && inspection !== "missing") return `cache_${inspection}`;
  return undefined;
}

interface GuardRecordSync {
  readonly cwd: string;
  readonly existing: TurnEndFindingsCache | undefined;
  readonly inlineBlockers: readonly InlineBlockerRecord[];
  readonly inlineFiles: string[];
  readonly existingBlockingFiles: string[];
  readonly editedKey: string | undefined;
}

function blockingFilesAfterEdit(sync: GuardRecordSync): string[] {
  const { cwd, editedKey, existingBlockingFiles } = sync;
  if (!editedKey || existingBlockingFiles.length === 0) return existingBlockingFiles;
  return existingBlockingFiles.filter((file) => guardPathKey(file, cwd) !== editedKey);
}

function affectedFilesAfterEdit(sync: GuardRecordSync): string[] {
  const { cwd, existing, editedKey } = sync;
  const affectedFiles = [...(existing?.affectedFiles ?? []), ...sync.inlineFiles];
  if (sync.inlineBlockers.length > 0 || !editedKey || !existing) return affectedFiles;
  const testFiles = existing.testFailureFiles ?? [];
  const isStillTestFailure = testFiles.some((file) => guardPathKey(file, cwd) === editedKey);
  const isUnknownBlockingPath =
    sync.existingBlockingFiles.length === 0 && !!existing.blockerContent;
  if (isStillTestFailure || isUnknownBlockingPath) return affectedFiles;
  return affectedFiles.filter((file) => guardPathKey(file, cwd) !== editedKey);
}

function blockerContentAfterEdit(
  sync: GuardRecordSync,
  remainingBlockingFiles: string[],
): string | undefined {
  if (sync.inlineBlockers.length > 0) {
    return sync.inlineBlockers.map((entry) => `${entry.filePath}: ${entry.summary}`).join("\n");
  }
  const clearedLastKnownBlocker =
    !!sync.editedKey &&
    sync.existingBlockingFiles.length > 0 &&
    remainingBlockingFiles.length === 0;
  return clearedLastKnownBlocker ? undefined : sync.existing?.blockerContent;
}

function syncedGuardRecord(
  runtime: RuntimeCoordinator,
  sync: GuardRecordSync,
  fileSeqByPath: Record<string, number>,
): TurnEndFindingsCache | undefined {
  const { existing } = sync;
  const remainingBlockingFiles = blockingFilesAfterEdit(sync);
  const blockerContent = blockerContentAfterEdit(sync, remainingBlockingFiles);
  const hasTestFailures = existing?.testFailures === true;
  const hasBlockers = !!blockerContent || hasTestFailures;
  const content = [blockerContent, hasTestFailures ? existing?.testFailureContent : undefined]
    .filter((value): value is string => !!value)
    .join("\n\n");
  if (!hasBlockers && !content) return undefined;
  return {
    content: content || (existing?.content ?? ""),
    blockerContent,
    blockingFiles: sync.inlineBlockers.length > 0 ? sync.inlineFiles : remainingBlockingFiles,
    hasBlockers,
    affectedFiles: affectedFilesAfterEdit(sync),
    sessionId: runtime.telemetrySessionId,
    projectSeqStart: runtime.turnStartProjectSeq,
    projectSeqEnd: runtime.projectSeq,
    fileSeqByPath,
    fileContentHashes: {},
    consumed: false,
    testFailures: existing?.testFailures,
    testFailureContent: existing?.testFailureContent,
    testFailureFiles: existing?.testFailureFiles,
  };
}

interface GuardRecordSyncInput {
  readonly cwd: string;
  readonly editedFilePath: string | undefined;
  readonly inlineBlockers: InlineBlockerRecord[];
  readonly inspection: string;
  readonly existing: TurnEndFindingsCache | undefined;
}

type GuardRecordSyncPlan = { unknownReason: string } | { record: TurnEndFindingsCache | undefined };

function planGuardRecordSync(
  runtime: RuntimeCoordinator,
  input: GuardRecordSyncInput,
): GuardRecordSyncPlan {
  const { cwd, existing, inlineBlockers } = input;
  const untrustedReason = untrustedGuardCacheReason(
    runtime,
    existing,
    input.inspection,
    inlineBlockers.length > 0,
  );
  if (untrustedReason) return { unknownReason: untrustedReason };
  const fileSeqByPath = guardFileSeqByPath(runtime, cwd);
  const sync: GuardRecordSync = {
    cwd,
    existing,
    inlineBlockers,
    inlineFiles: inlineBlockers.map((entry) => resolveGuardPath(entry.filePath, cwd)),
    existingBlockingFiles: existing?.blockingFiles ?? [],
    editedKey: input.editedFilePath ? guardPathKey(input.editedFilePath, cwd) : undefined,
  };
  if (
    existing?.blockerContent &&
    !hasCompleteBlockingProvenance(existing.blockerContent, sync.existingBlockingFiles, cwd)
  ) {
    return { unknownReason: "blocking_provenance_untrusted" };
  }
  return { record: syncedGuardRecord(runtime, sync, fileSeqByPath) };
}

export function syncGitGuardRecord(
  runtime: RuntimeCoordinator,
  cacheManager: CacheManager,
  cwd: string,
  editedFilePath?: string,
): void {
  const inlineBlockers = runtime.getInlineBlockersSnapshot?.() ?? [];
  const inspection = cacheManager.inspectCache(TURN_END_FINDINGS, cwd);
  const existing = cacheRecord(cacheManager, cwd);
  const plan = planGuardRecordSync(runtime, {
    cwd,
    editedFilePath,
    inlineBlockers,
    inspection,
    existing,
  });
  if ("unknownReason" in plan) {
    markCacheUnknown(runtime, plan.unknownReason);
    return;
  }
  if (!plan.record) {
    cacheManager.clearCache(TURN_END_FINDINGS, cwd);
    return;
  }
  writeGitGuardRecord(cacheManager, runtime, cwd, plan.record);
}

async function syncHeldGuardRecord(
  runtime: RuntimeCoordinator,
  cacheManager: CacheManager,
  cwd: string,
  editedFilePath: string | undefined,
  generation: number,
): Promise<void> {
  const inlineBlockers = (await runtime.getInlineBlockersSnapshotAsync?.()) ?? [];
  const inspection = await cacheManager.inspectCacheAsync(TURN_END_FINDINGS, cwd);
  const existing = await cacheRecordAsync(cacheManager, cwd);
  if (!runtime.isCurrentSession(generation)) return;
  const plan = planGuardRecordSync(runtime, {
    cwd,
    editedFilePath,
    inlineBlockers,
    inspection,
    existing,
  });
  if ("unknownReason" in plan) {
    markCacheUnknown(runtime, plan.unknownReason);
    return;
  }
  if (!plan.record) {
    await cacheManager.clearCacheAsync(TURN_END_FINDINGS, cwd);
    return;
  }
  await writeHeldGuardRecord(cacheManager, runtime, cwd, plan.record, generation);
}

export function syncGitGuardRecordAsync(
  runtime: RuntimeCoordinator,
  cacheManager: CacheManager,
  cwd: string,
  editedFilePath?: string,
): Promise<void> {
  const generation = runtime.sessionGeneration;
  return withFindingsCacheLock(cwd, TURN_END_FINDINGS, () =>
    syncHeldGuardRecord(runtime, cacheManager, cwd, editedFilePath, generation),
  );
}

function mergedTestFailureRecord(
  existing: TurnEndFindingsCache | undefined,
  cwd: string,
  runtime: RuntimeCoordinator,
  content: string,
  files: string[],
): TurnEndFindingsCache {
  const fileSeqByPath = guardFileSeqByPath(runtime, cwd);
  const failedFiles = files.map((file) => resolveGuardPath(file, cwd));
  const blockerContent = existing?.blockerContent;
  const testFailureFiles = [...(existing?.testFailureFiles ?? []), ...failedFiles].filter(
    (file, index, all) =>
      all.findIndex((candidate) => guardPathKey(candidate, cwd) === guardPathKey(file, cwd)) ===
      index,
  );
  return {
    content: [blockerContent, content].filter(Boolean).join("\n\n"),
    blockerContent,
    blockingFiles: existing?.blockingFiles ?? [],
    testFailureContent: content,
    testFailureFiles: testFailureFiles,
    hasBlockers: true,
    affectedFiles: [...(existing?.affectedFiles ?? []), ...failedFiles],
    sessionId: runtime.telemetrySessionId,
    projectSeqStart: runtime.turnStartProjectSeq,
    projectSeqEnd: runtime.projectSeq,
    fileSeqByPath,
    fileContentHashes: {},
    consumed: false,
    testFailures: true,
  };
}

export function mergeGitGuardTestFailure(
  cacheManager: CacheManager,
  cwd: string,
  runtime: RuntimeCoordinator,
  content: string,
  files: string[],
): Promise<void> {
  const generation = runtime.sessionGeneration;
  return withFindingsCacheLock(cwd, TURN_END_FINDINGS, async () => {
    const existing = await cacheRecordAsync(cacheManager, cwd);
    if (!runtime.isCurrentSession(generation)) return;
    const record = mergedTestFailureRecord(existing, cwd, runtime, content, files);
    await writeHeldGuardRecord(cacheManager, runtime, cwd, record, generation);
  });
}

type ClearedTestFailure = { clear: true } | { record: TurnEndFindingsCache } | undefined;

function clearedTestFailureRecord(
  existing: TurnEndFindingsCache | undefined,
  cwd: string,
  runtime: RuntimeCoordinator,
  passedFiles: string[],
): ClearedTestFailure {
  if (!existing?.testFailures) return undefined;
  const passedKeys = new Set(
    (passedFiles.length > 0 ? passedFiles : (existing.testFailureFiles ?? [])).map((file) =>
      guardPathKey(file, cwd),
    ),
  );
  const remainingFiles = (existing.testFailureFiles ?? []).filter(
    (file) => !passedKeys.has(guardPathKey(file, cwd)),
  );
  const blockerContent = existing.blockerContent ?? "";
  if (!blockerContent && remainingFiles.length === 0) return { clear: true };
  const blockingKeys = new Set(
    (existing.blockingFiles ?? []).map((file) => guardPathKey(file, cwd)),
  );
  const affectedFiles = existing.affectedFiles.filter(
    (file) =>
      blockingKeys.has(guardPathKey(file, cwd)) ||
      remainingFiles.some((testFile) => guardPathKey(testFile, cwd) === guardPathKey(file, cwd)),
  );
  return {
    record: {
      ...existing,
      content: blockerContent,
      blockerContent,
      affectedFiles,
      testFailures: remainingFiles.length > 0,
      testFailureContent: remainingFiles.length > 0 ? existing.testFailureContent : undefined,
      testFailureFiles: remainingFiles.length > 0 ? remainingFiles : undefined,
      hasBlockers: !!blockerContent || remainingFiles.length > 0,
      sessionId: runtime.telemetrySessionId,
      projectSeqStart: runtime.turnStartProjectSeq,
      projectSeqEnd: runtime.projectSeq,
      fileSeqByPath: Object.fromEntries(
        runtime.getFileSeqEntries().map(([filePath, seq]) => [guardPathKey(filePath, cwd), seq]),
      ),
      fileContentHashes: {},
    },
  };
}

export function clearGitGuardTestFailure(
  cacheManager: CacheManager,
  cwd: string,
  runtime: RuntimeCoordinator,
  passedFiles: string[] = [],
): Promise<void> {
  const generation = runtime.sessionGeneration;
  return withFindingsCacheLock(cwd, TURN_END_FINDINGS, async () => {
    const existing = await cacheRecordAsync(cacheManager, cwd);
    if (!runtime.isCurrentSession(generation)) return;
    const cleared = clearedTestFailureRecord(existing, cwd, runtime, passedFiles);
    if (!cleared) return;
    if ("clear" in cleared) {
      await cacheManager.clearCacheAsync(TURN_END_FINDINGS, cwd);
      return;
    }
    await writeHeldGuardRecord(cacheManager, runtime, cwd, cleared.record, generation);
  });
}

const COMMIT_BLOCKED_REASON =
  "🔴 COMMIT BLOCKED (--lens-guard): unresolved blockers must be fixed before commit/push.";
const COMMIT_BLOCKED_HINT = "Run diagnostics_report mode=all for full details, then commit again.";

function runtimeBlockerDecision(
  runtime: RuntimeCoordinator,
  cwd: string,
): GuardDecision | undefined {
  if (runtime.gitGuardHasBlockers) {
    logDecision(cwd, "blocked", "runtime_blockers", { projectSeq: runtime.projectSeq });
    const detail = runtime.gitGuardSummary ? `\n${runtime.gitGuardSummary}` : "";
    return { block: true, reason: `${COMMIT_BLOCKED_REASON}${detail}\n${COMMIT_BLOCKED_HINT}` };
  }
  if (runtime.gitGuardCacheUnknownReason) {
    return unknown(cwd, runtime.gitGuardCacheUnknownReason);
  }
  return undefined;
}

type GuardRecordRead = { decision: GuardDecision } | { record: TurnEndFindingsCache };

async function readBlockingRecord(
  cacheManager: CacheManager,
  cwd: string,
): Promise<GuardRecordRead> {
  const inspection = await cacheManager.inspectCacheAsync(TURN_END_FINDINGS, cwd);
  if (inspection === "missing") {
    logDecision(cwd, "allowed", "no_record");
    return { decision: { block: false } };
  }
  if (inspection !== "fresh") return { decision: unknown(cwd, `cache_${inspection}`) };
  const pending = await cacheManager.readCacheAsync(TURN_END_FINDINGS, cwd, isTurnEndFindingsCache);
  if (!pending) return { decision: unknown(cwd, "cache_malformed") };
  if (!pending.data.hasBlockers) {
    logDecision(cwd, "allowed", "advisory_only");
    return { decision: { block: false } };
  }
  return { record: pending.data };
}

function recordRevisionMismatch(
  record: TurnEndFindingsCache,
  runtime: RuntimeCoordinator,
  cwd: string,
): GuardDecision | undefined {
  if (record.affectedFilesTruncated) return unknown(cwd, "affected_files_truncated");
  if (record.sessionId !== runtime.telemetrySessionId) return unknown(cwd, "session_mismatch");
  if (record.projectSeqEnd !== runtime.projectSeq) {
    return unknown(cwd, "project_sequence_mismatch", {
      recordedProjectSeq: record.projectSeqEnd,
      currentProjectSeq: runtime.projectSeq,
    });
  }
  return undefined;
}

function contentHashChanged(expectedHash: string | undefined, currentHash: string): boolean {
  return (
    !expectedHash ||
    expectedHash.startsWith("unreadable:") ||
    currentHash.startsWith("unreadable:") ||
    expectedHash !== currentHash
  );
}

type AffectedFileCheck = { decision: GuardDecision } | { live: boolean };

async function liveAffectedFileCheck(
  resolved: string,
  expectedHash: string | undefined,
  ignoredByProject: boolean,
  cwd: string,
): Promise<AffectedFileCheck> {
  if (ignoredByProject) return { live: false };
  const currentHash = await currentFileFingerprint(resolved);
  if (currentHash === "missing") return { live: false };
  if (contentHashChanged(expectedHash, currentHash)) {
    return { decision: unknown(cwd, "file_content_changed", { file: resolved }) };
  }
  return { live: true };
}

async function checkAffectedFile(
  file: string,
  record: TurnEndFindingsCache,
  runtime: RuntimeCoordinator,
  cwd: string,
  ignored: ReadonlySet<string> | undefined,
): Promise<AffectedFileCheck> {
  const resolved = resolveGuardPath(file, cwd);
  const key = guardPathKey(resolved, cwd);
  const recordedSeq = record.fileSeqByPath[key];
  if (recordedSeq === undefined || recordedSeq !== (runtime.getFileSeq?.(resolved) ?? 0)) {
    return { decision: unknown(cwd, "file_sequence_mismatch", { file: resolved }) };
  }
  if (!ignored) return { decision: unknown(cwd, "file_unreadable", { file: resolved }) };
  try {
    return await liveAffectedFileCheck(
      resolved,
      record.fileContentHashes[key],
      ignored.has(resolved),
      cwd,
    );
  } catch {
    return { decision: unknown(cwd, "file_unreadable", { file: resolved }) };
  }
}

async function ignoredAffectedFiles(
  record: TurnEndFindingsCache,
  runtime: RuntimeCoordinator,
  cwd: string,
): Promise<ReadonlySet<string> | undefined> {
  const ignoreRoot = runtime.projectRoot || cwd;
  const resolvedFiles = record.affectedFiles.map((file) => resolveGuardPath(file, cwd));
  try {
    return await findIgnoredProjectFiles(resolvedFiles, ignoreRoot);
  } catch {
    return undefined;
  }
}

async function affectedFilesDecision(
  record: TurnEndFindingsCache,
  runtime: RuntimeCoordinator,
  cwd: string,
): Promise<GuardDecision> {
  const ignored = await ignoredAffectedFiles(record, runtime, cwd);
  let liveFileCount = 0;
  for (const file of record.affectedFiles) {
    const check = await checkAffectedFile(file, record, runtime, cwd, ignored);
    if ("decision" in check) return check.decision;
    if (check.live) liveFileCount += 1;
  }
  if (record.affectedFiles.length === 0) return unknown(cwd, "blocker_without_affected_file");
  if (liveFileCount === 0) {
    logDecision(cwd, "allowed", "affected_files_resolved", { projectSeq: record.projectSeqEnd });
    return { block: false };
  }
  logDecision(cwd, "blocked", "cache_blockers", {
    projectSeq: record.projectSeqEnd,
    affectedFileCount: record.affectedFiles.length,
  });
  return { block: true, reason: `${COMMIT_BLOCKED_REASON}\n${COMMIT_BLOCKED_HINT}` };
}

export async function evaluateGitGuard(
  runtime: RuntimeCoordinator,
  cacheManager: CacheManager,
  cwd: string,
): Promise<GuardDecision> {
  const runtimeDecision = runtimeBlockerDecision(runtime, cwd);
  if (runtimeDecision) return runtimeDecision;
  const read = await withFindingsCacheLock(cwd, TURN_END_FINDINGS, () =>
    readBlockingRecord(cacheManager, cwd),
  );
  if ("decision" in read) return read.decision;
  return (
    recordRevisionMismatch(read.record, runtime, cwd) ??
    (await affectedFilesDecision(read.record, runtime, cwd))
  );
}
