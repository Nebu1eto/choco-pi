import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  open,
  readFile,
  readlink,
  realpath,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { lock } from "proper-lockfile";
import {
  cloneJsonData,
  describeJsonDataViolation,
  isJsonData,
  jsonObjectOf,
  type JsonData,
  type JsonObject,
} from "./json.ts";
import { acquireRegisterLock } from "./register-lock.ts";
import { errorCode, errorMessage, isString } from "./value-guards.ts";

/** Top-level key in `<agentDir>/settings.json` that holds every choco-pi extension section. */
export const CHOCO_PI_SETTINGS_KEY = "chocoPi";

/** Any JSON value that can be stored in `settings.json`: strict JSON data. */
export type SettingsValue = JsonData;

/** A JSON object stored in `settings.json`. */
export type SettingsObject = JsonObject;

/** Result of a lock-free read of `<agentDir>/settings.json`. */
export type SettingsReadResult =
  | { kind: "absent" }
  | { kind: "ok"; document: SettingsObject }
  | { kind: "invalid"; reason: string };

/**
 * Result of `readChocoPiSectionResult`. `absent`: no file, no `chocoPi` key or no own section key. `invalid`: an
 * unreadable or malformed file, or a `chocoPi` value that is not an object; the diagnostic names the file.
 */
export type ChocoPiSectionReadResult =
  | { readonly kind: "absent" }
  | { readonly kind: "ok"; readonly value: SettingsValue }
  | { readonly kind: "invalid"; readonly diagnostic: string };

/** Keys to set to a value, or to delete with `undefined`. */
export type SettingsPatch = { readonly [key: string]: SettingsValue | undefined };

/** Result of `updateAgentSettings`: whether the file changed, and the top-level settings now stored without `chocoPi`. */
export type AgentSettingsUpdateResult = {
  readonly changed: boolean;
  readonly settings: SettingsObject;
};

/** What a section converter makes of a parsed legacy file: the section value, or why the file cannot be used. */
export type LegacyConversion =
  | {
      readonly kind: "converted";
      readonly value: SettingsValue;
      readonly dropped?: readonly string[];
    }
  | { readonly kind: "rejected"; readonly reason: string };

/** Input of `migrateLegacySettings`. `legacyPaths` are tried in order; the first existing file is the source. */
export type LegacyMigrationRequest = {
  readonly agentDir: string;
  readonly section: string;
  readonly legacyPaths: readonly string[];
  readonly convert: (legacy: SettingsValue) => LegacyConversion;
};

/** The settings file and section a `LegacyMigrationResult` refers to. */
export type LegacyMigrationTarget = { readonly settingsPath: string; readonly section: string };

/**
 * Result of `migrateLegacySettings`. `migrated` and `archive-failed` both committed the section; `archive-failed` left
 * the legacy file at `legacyPath` because renaming it to `archivePath` failed. `legacy-invalid` and `failed` changed
 * nothing. `dropped` names legacy settings the converter did not carry over.
 */
export type LegacyMigrationResult = LegacyMigrationTarget & LegacyMigrationStep;

type LegacyMigrationStep =
  | { readonly kind: "no-legacy" }
  | { readonly kind: "already-present" }
  | {
      readonly kind: "migrated";
      readonly legacyPath: string;
      readonly archivePath: string;
      readonly dropped: readonly string[];
    }
  | {
      readonly kind: "archive-failed";
      readonly legacyPath: string;
      readonly archivePath: string;
      readonly dropped: readonly string[];
      readonly reason: string;
    }
  | { readonly kind: "legacy-invalid"; readonly legacyPath: string; readonly reason: string }
  | { readonly kind: "failed"; readonly legacyPaths: readonly string[]; readonly reason: string };

/** A legacy project settings file that is no longer read, and the section that replaced it. */
export type LegacyProjectNoticeTarget = {
  readonly agentDir: string;
  readonly section: string;
  /** Lowercase owner phrase used mid-sentence, such as `advisor` or `background compaction`. */
  readonly label: string;
  readonly projectFilePath: string;
};

/**
 * How a session shows the legacy project file notice. `hasUI` is the session's `ctx.hasUI`; without a UI nothing is
 * shown or persisted, because `ctx.ui.notify` is a no-op there. `deliver` shows the notice and returns `true` only when
 * a live session received it. It runs while the settings lock is held, so it must be synchronous and must not write
 * agent settings.
 */
export type LegacyProjectNoticeDelivery = {
  readonly hasUI: boolean;
  readonly deliver: (notice: string) => boolean;
};

/** Input of `announceLegacyProjectFile`. */
export type LegacyProjectNoticeRequest = LegacyProjectNoticeTarget & LegacyProjectNoticeDelivery;

/** Outcome of `announceLegacyProjectFile`. */
export type LegacyProjectNoticeOutcome = "announced" | "already-announced" | "not-delivered";

/** Thrown by writes and migrations when `settings.json` is not valid JSON or its root is not an object; the file is left untouched. */
export class AgentSettingsInvalidError extends Error {
  override readonly name = "AgentSettingsInvalidError";
}

/** Thrown when the `settings.json` lock cannot be acquired or is lost before the write; nothing is written. */
export class AgentSettingsLockError extends Error {
  override readonly name = "AgentSettingsLockError";
}

const LEGACY_PROJECT_NOTICES_SECTION = "legacyProjectNotices";
const LEGACY_PROJECT_NOTICE_LIMIT = 100;
const MIGRATED_SUFFIX = ".migrated";
const NEW_FILE_MODE = 0o600;
const PARSE_RETRY_COUNT = 3;
const PARSE_RETRY_DELAY_MS = 25;
const MAX_SYMLINK_HOPS = 32;
const SECTIONS_WRITTEN_SEPARATELY = `${CHOCO_PI_SETTINGS_KEY} is written per section through updateChocoPiSection`;
const JSON_ERROR_LOCATION =
  / (?:in|after) JSON at position (?<position>\d+)(?: \(line (?<line>\d+) column (?<column>\d+)\))?$/u;
const KNOWN_JSON_FAILURE_DETAILS: ReadonlySet<string> = new Set([
  "Unexpected end of JSON input",
  "Unexpected number",
  "Unexpected string",
  "Expected property name or '}'",
  "Expected ',' or ']' after array element",
  "Expected ',' or '}' after property value",
  "Expected ':' after property name",
  "Expected double-quoted property name",
  "Unterminated string",
  "Exponent part is missing a number",
  "Unexpected non-whitespace character",
  "Bad escaped character",
  "Bad control character in string literal",
  "Bad Unicode escape",
  "No number after minus sign",
  "Unterminated fractional number",
]);
const LOCK_RETRIES = { retries: 40, minTimeout: 20, maxTimeout: 250 };
const LOCK_OPTIONS = { realpath: false, stale: 10_000, retries: LOCK_RETRIES };
const WRITER_LOCK_SUFFIX = ".choco-lock";

type ParsedSettings =
  | { kind: "ok"; value: SettingsValue }
  | { kind: "invalid"; reason: string; retryable: boolean };

type FileRead =
  | { kind: "absent" }
  | { kind: "text"; text: string }
  | { kind: "error"; reason: string };

type SettingsChange<Result> = { document: SettingsObject | undefined; result: Result };

type LockedMigrationStep =
  | { readonly kind: "already-present" }
  | { readonly kind: "no-legacy" }
  | { readonly kind: "legacy-invalid"; readonly legacyPath: string; readonly reason: string }
  | { readonly kind: "moved"; readonly legacyPath: string; readonly dropped: readonly string[] };

type SettledMigrationStep = Exclude<LegacyMigrationStep, { readonly kind: "failed" }>;

type ReleaseLock = () => Promise<void>;

/** Absolute path of the global settings file Pi reads and writes for `agentDir`. */
export function agentSettingsPath(agentDir: string): string {
  return path.join(path.resolve(agentDir), "settings.json");
}

/** Where `chocoPi.<section>` lives, for diagnostics: `<settings path> -> chocoPi.<section>`. */
export function chocoPiSectionLocation(agentDir: string, section: string): string {
  return `${agentSettingsPath(agentDir)} -> ${sectionLabel(section)}`;
}

/** Reads `<agentDir>/settings.json` without the lock, retrying parse failures caused by in-place writers. */
export function readAgentSettings(agentDir: string): Promise<SettingsReadResult> {
  return readSettingsDocument(agentSettingsPath(agentDir));
}

/**
 * Reads `chocoPi.<section>` without the lock and tells a missing section apart from an unusable settings file. Only
 * own keys count, so `chocoPi.toString` is absent.
 */
export async function readChocoPiSectionResult(
  agentDir: string,
  section: string,
): Promise<ChocoPiSectionReadResult> {
  const settingsPath = agentSettingsPath(agentDir);
  const read = await readSettingsDocument(settingsPath);
  if (read.kind === "absent") return { kind: "absent" };
  if (read.kind === "invalid")
    return { kind: "invalid", diagnostic: `${settingsPath}: ${read.reason}` };
  const container = ownEntry(read.document, CHOCO_PI_SETTINGS_KEY);
  if (container === undefined) return { kind: "absent" };
  const sections = jsonObjectOf(container);
  if (sections === undefined) {
    return {
      kind: "invalid",
      diagnostic: `${settingsPath}: ${CHOCO_PI_SETTINGS_KEY} is not a JSON object`,
    };
  }
  const value = ownEntry(sections, section);
  return value === undefined ? { kind: "absent" } : { kind: "ok", value };
}

/** Reads one top-level key from the global settings file; `undefined` when absent or unreadable. */
export async function readTopLevelAgentSetting(
  agentDir: string,
  key: string,
): Promise<SettingsValue | undefined> {
  const read = await readAgentSettings(agentDir);
  return read.kind === "ok" ? ownEntry(read.document, key) : undefined;
}

/**
 * Replaces `chocoPi.<section>` under the settings lock with the value `update` returns for the current one, read fresh
 * under the lock. `update` receives a copy. `undefined` deletes the section. Resolves to the section value now stored.
 */
export async function updateChocoPiSection(
  agentDir: string,
  section: string,
  update: (current: SettingsValue | undefined) => SettingsValue | undefined,
): Promise<SettingsValue | undefined> {
  const stored = await changeAgentSettings(agentDir, (document) => {
    const current = readSectionForWrite(document, section);
    const next = update(current === undefined ? undefined : cloneJsonData(current));
    assertSettingsValue(next, sectionLabel(section));
    if (sameSettingsValue(current, next)) return { document: undefined, result: current };
    return { document: withSection(document, section, next), result: next };
  });
  return stored;
}

/**
 * Applies `patch` to the object in `chocoPi.<section>`, read fresh under the settings lock, so concurrent changes to
 * other keys survive. An absent section starts empty. Throws `AgentSettingsInvalidError` when the section holds
 * something other than an object. Resolves to the section object now stored.
 */
export async function patchChocoPiSection(
  agentDir: string,
  section: string,
  patch: SettingsPatch,
): Promise<SettingsObject> {
  const label = sectionLabel(section);
  for (const [key, value] of Object.entries(patch)) assertSettingsValue(value, `${label}.${key}`);
  const stored = await changeAgentSettings(agentDir, (document) => {
    const current = readSectionForWrite(document, section);
    const base = current === undefined ? {} : jsonObjectOf(current);
    if (base === undefined) throw new AgentSettingsInvalidError(`${label} is not a JSON object`);
    const next = withEntries(base, patch);
    if (sameSettingsValue(base, next)) return { document: undefined, result: base };
    return { document: withSection(document, section, next), result: next };
  });
  return stored;
}

/**
 * Changes any number of top-level keys in one locked read-modify-write. `update` receives a copy of the current
 * top-level settings without `chocoPi` and returns the complete replacement, also without `chocoPi`; the `chocoPi`
 * sections are kept as stored. Nothing is written when the result equals the current settings.
 */
export async function updateAgentSettings(
  agentDir: string,
  update: (settings: SettingsObject) => SettingsObject,
): Promise<AgentSettingsUpdateResult> {
  const outcome = await changeAgentSettings<AgentSettingsUpdateResult>(agentDir, (document) => {
    const stored = document ?? {};
    const current = withEntries(stored, { [CHOCO_PI_SETTINGS_KEY]: undefined });
    const next = update(cloneSettingsObject(current));
    assertTopLevelSettings(next);
    if (sameSettingsValue(current, next)) {
      return { document: undefined, result: { changed: false, settings: current } };
    }
    return {
      document: withRestoredSections(next, stored),
      result: { changed: true, settings: next },
    };
  });
  return outcome;
}

/** Sets or, with `undefined`, deletes one top-level key under the settings lock. Resolves to whether the file changed. */
export async function writeTopLevelAgentSetting(
  agentDir: string,
  key: string,
  value: SettingsValue | undefined,
): Promise<boolean> {
  if (key === CHOCO_PI_SETTINGS_KEY) throw new TypeError(SECTIONS_WRITTEN_SEPARATELY);
  assertSettingsValue(value, key);
  const { changed } = await updateAgentSettings(agentDir, (settings) =>
    withEntries(settings, { [key]: value }),
  );
  return changed;
}

/**
 * Moves the first existing legacy settings file into `chocoPi.<section>` once and renames it to `<name>.migrated`. An
 * existing section is never overwritten. Never throws: lock, settings-file and converter failures resolve to `failed`.
 */
export async function migrateLegacySettings(
  request: LegacyMigrationRequest,
): Promise<LegacyMigrationResult> {
  const target = {
    settingsPath: agentSettingsPath(request.agentDir),
    section: request.section,
  };
  try {
    return { ...target, ...(await migrateLegacyFile(request)) };
  } catch (error) {
    return {
      ...target,
      kind: "failed",
      legacyPaths: request.legacyPaths,
      reason: errorMessage(error),
    };
  }
}

/** The diagnostic a migration result calls for, or `undefined` when there is nothing to tell the user. */
export function formatLegacyMigrationDiagnostic(
  result: LegacyMigrationResult,
  label: string,
): string | undefined {
  const location = `${result.settingsPath} -> ${sectionLabel(result.section)}`;
  if (result.kind === "no-legacy" || result.kind === "already-present") return undefined;
  if (result.kind === "legacy-invalid") {
    return `Could not migrate ${label} settings from ${result.legacyPath}: ${result.reason}. The file is left in place and no longer read; set ${label} settings in ${location}.`;
  }
  if (result.kind === "failed") {
    return `Could not migrate ${label} settings from ${result.legacyPaths.join(", ")} into ${location}: ${result.reason}`;
  }
  const moved = `Moved ${label} settings from ${result.legacyPath} to ${location}`;
  const dropped = droppedSentence(result.dropped);
  if (result.kind === "archive-failed") {
    return `${moved}, but could not rename the file to ${result.archivePath}: ${result.reason}. It is no longer read; remove it.${dropped}`;
  }
  return dropped === "" ? undefined : `${moved}.${dropped}`;
}

/** The standard notice that a legacy project settings file is no longer read. */
export function formatLegacyProjectNotice(target: LegacyProjectNoticeTarget): string {
  const location = chocoPiSectionLocation(target.agentDir, target.section);
  return `${path.resolve(target.projectFilePath)} is no longer read; ${target.label} settings are global only: ${location}.`;
}

/**
 * Shows the legacy project file notice once per absolute path. The acknowledgement is persisted in
 * `chocoPi.legacyProjectNotices` (newest 100) only after `deliver` reports a live delivery, under the settings lock,
 * so a session that ends first, or one without a UI, leaves the notice for the next one. Throws
 * `AgentSettingsInvalidError` or `AgentSettingsLockError` without delivering when the settings file cannot be updated.
 */
export async function announceLegacyProjectFile(
  request: LegacyProjectNoticeRequest,
): Promise<LegacyProjectNoticeOutcome> {
  if (!request.hasUI) return "not-delivered";
  const projectFilePath = path.resolve(request.projectFilePath);
  if ((await legacyProjectNotices(request.agentDir)).includes(projectFilePath)) {
    return "already-announced";
  }
  const notice = formatLegacyProjectNotice(request);
  const outcome = await changeAgentSettings<LegacyProjectNoticeOutcome>(
    request.agentDir,
    (document) => {
      const notices = noticePaths(readSectionForWrite(document, LEGACY_PROJECT_NOTICES_SECTION));
      if (notices.includes(projectFilePath))
        return { document: undefined, result: "already-announced" };
      if (!request.deliver(notice)) return { document: undefined, result: "not-delivered" };
      const acknowledged = [...notices, projectFilePath].slice(-LEGACY_PROJECT_NOTICE_LIMIT);
      return {
        document: withSection(document, LEGACY_PROJECT_NOTICES_SECTION, acknowledged),
        result: "announced",
      };
    },
  );
  return outcome;
}

async function migrateLegacyFile(request: LegacyMigrationRequest): Promise<SettledMigrationStep> {
  const settled = await migrationOutcomeWithoutLock(request);
  if (settled !== undefined) return { kind: settled };
  const step = await changeAgentSettings<LockedMigrationStep>(request.agentDir, (document) =>
    moveLegacyIntoSection(document, request),
  );
  if (step.kind !== "moved") return step;
  return archiveLegacyFile(step.legacyPath, step.dropped);
}

async function migrationOutcomeWithoutLock(
  request: LegacyMigrationRequest,
): Promise<"already-present" | "no-legacy" | undefined> {
  const read = await readChocoPiSectionResult(request.agentDir, request.section);
  if (read.kind === "ok") return "already-present";
  for (const legacyPath of request.legacyPaths) {
    if (await mayExist(legacyPath)) return undefined;
  }
  return "no-legacy";
}

async function moveLegacyIntoSection(
  document: SettingsObject | undefined,
  request: LegacyMigrationRequest,
): Promise<SettingsChange<LockedMigrationStep>> {
  if (readSectionForWrite(document, request.section) !== undefined) {
    return { document: undefined, result: { kind: "already-present" } };
  }
  for (const legacyPath of request.legacyPaths) {
    const file = await readTextFile(legacyPath);
    if (file.kind === "absent") continue;
    const conversion = convertLegacyFile(file, request.convert);
    if (conversion.kind === "rejected") {
      return {
        document: undefined,
        result: { kind: "legacy-invalid", legacyPath, reason: conversion.reason },
      };
    }
    assertSettingsValue(conversion.value, sectionLabel(request.section));
    return {
      document: withSection(document, request.section, conversion.value),
      result: { kind: "moved", legacyPath, dropped: conversion.dropped ?? [] },
    };
  }
  return { document: undefined, result: { kind: "no-legacy" } };
}

function convertLegacyFile(
  file: Exclude<FileRead, { kind: "absent" }>,
  convert: (legacy: SettingsValue) => LegacyConversion,
): LegacyConversion {
  if (file.kind === "error") return { kind: "rejected", reason: file.reason };
  const parsed = parseSettingsValue(file.text);
  if (parsed.kind === "invalid") return { kind: "rejected", reason: parsed.reason };
  return convert(parsed.value);
}

async function archiveLegacyFile(
  legacyPath: string,
  dropped: readonly string[],
): Promise<SettledMigrationStep> {
  const archivePath = `${legacyPath}${MIGRATED_SUFFIX}`;
  try {
    await rename(legacyPath, archivePath);
    return { kind: "migrated", legacyPath, archivePath, dropped };
  } catch (error) {
    return {
      kind: "archive-failed",
      legacyPath,
      archivePath,
      dropped,
      reason: errorMessage(error),
    };
  }
}

function droppedSentence(dropped: readonly string[]): string {
  if (dropped.length === 0) return "";
  return ` These settings were not carried over: ${dropped.join(", ")}.`;
}

async function mayExist(filePath: string): Promise<boolean> {
  try {
    await lstat(filePath);
    return true;
  } catch (error) {
    return errorCode(error) !== "ENOENT";
  }
}

async function legacyProjectNotices(agentDir: string): Promise<string[]> {
  const read = await readChocoPiSectionResult(agentDir, LEGACY_PROJECT_NOTICES_SECTION);
  return read.kind === "ok" ? noticePaths(read.value) : [];
}

function noticePaths(value: SettingsValue | undefined): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => isString(entry)) : [];
}

async function changeAgentSettings<Result>(
  agentDir: string,
  change: (
    document: SettingsObject | undefined,
  ) => SettingsChange<Result> | Promise<SettingsChange<Result>>,
): Promise<Result> {
  const settingsPath = agentSettingsPath(agentDir);
  await mkdir(path.dirname(settingsPath), { recursive: true });
  let lockLost: Error | undefined;
  const onCompromised = (error: Error): void => {
    lockLost = error;
  };
  const releases: ReleaseLock[] = [];
  try {
    releases.push(await acquireWriterLock(settingsPath));
    releases.push(await acquireSettingsLock(settingsPath, onCompromised));
    const target = await resolveWriteTarget(settingsPath);
    const canonicalTarget = await canonicalFilePath(target);
    if (canonicalTarget !== (await canonicalFilePath(settingsPath))) {
      releases.push(await acquireSettingsLock(canonicalTarget, onCompromised));
    }
    const current = await readSettingsDocument(settingsPath);
    if (current.kind === "invalid") {
      throw new AgentSettingsInvalidError(`${settingsPath}: ${current.reason}`);
    }
    const { document, result } = await change(current.kind === "ok" ? current.document : undefined);
    if (document !== undefined) {
      await writeSettingsDocument(target, document, () => {
        if (lockLost !== undefined) {
          throw new AgentSettingsLockError(`${settingsPath}: settings lock lost before write`, {
            cause: lockLost,
          });
        }
      });
    }
    return result;
  } finally {
    await releaseSettingsLocks(releases);
  }
}

async function canonicalFilePath(filePath: string): Promise<string> {
  return path.join(await realpath(path.dirname(filePath)), path.basename(filePath));
}

async function acquireSettingsLock(
  settingsPath: string,
  onCompromised: (error: Error) => void,
): Promise<ReleaseLock> {
  try {
    return await lock(settingsPath, { ...LOCK_OPTIONS, onCompromised });
  } catch (error) {
    throw settingsLockUnavailable(settingsPath, errorMessage(error), { cause: error });
  }
}

async function acquireWriterLock(settingsPath: string): Promise<ReleaseLock> {
  try {
    return await acquireRegisterLock(`${settingsPath}${WRITER_LOCK_SUFFIX}`, LOCK_RETRIES);
  } catch (error) {
    throw settingsLockUnavailable(settingsPath, errorMessage(error), { cause: error });
  }
}

function settingsLockUnavailable(
  settingsPath: string,
  reason: string,
  options: ErrorOptions,
): AgentSettingsLockError {
  return new AgentSettingsLockError(
    `${settingsPath}: cannot acquire settings lock: ${reason}`,
    options,
  );
}

async function releaseSettingsLocks(releases: ReleaseLock[]): Promise<void> {
  const release = releases.pop();
  if (release === undefined) return;
  try {
    await release();
  } catch (error) {
    if (errorCode(error) !== "ERELEASED") throw error;
  } finally {
    await releaseSettingsLocks(releases);
  }
}

async function readSettingsDocument(settingsPath: string): Promise<SettingsReadResult> {
  for (let attempt = 0; ; attempt += 1) {
    const file = await readTextFile(settingsPath);
    if (file.kind === "absent") return { kind: "absent" };
    if (file.kind === "error") return { kind: "invalid", reason: file.reason };
    const parsed = parseSettingsValue(file.text);
    if (parsed.kind === "ok") {
      const document = jsonObjectOf(parsed.value);
      if (document !== undefined) return { kind: "ok", document };
      return { kind: "invalid", reason: "root is not a JSON object" };
    }
    if (!parsed.retryable || attempt >= PARSE_RETRY_COUNT) {
      return { kind: "invalid", reason: parsed.reason };
    }
    await delay(PARSE_RETRY_DELAY_MS);
  }
}

async function readTextFile(filePath: string): Promise<FileRead> {
  try {
    return { kind: "text", text: await readFile(filePath, "utf8") };
  } catch (error) {
    if (errorCode(error) === "ENOENT") return { kind: "absent" };
    return { kind: "error", reason: `cannot read ${filePath}: ${errorMessage(error)}` };
  }
}

function parseSettingsValue(text: string): ParsedSettings {
  const body = text.startsWith("\uFEFF") ? text.slice(1) : text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch (error) {
    return {
      kind: "invalid",
      reason: `invalid JSON: ${describeJsonParseFailure(
        error instanceof Error ? error.name : "parse failure",
        errorMessage(error),
      )}`,
      retryable: true,
    };
  }
  if (!isJsonData(parsed)) {
    return { kind: "invalid", reason: "value is not JSON data", retryable: false };
  }
  return { kind: "ok", value: parsed };
}

function describeJsonParseFailure(kind: string, message: string): string {
  const location = JSON_ERROR_LOCATION.exec(message);
  const detail = jsonFailureDetail(
    location === null ? message : message.slice(0, location.index),
    kind,
  );
  const position = location?.groups?.position;
  const line = location?.groups?.line;
  const column = location?.groups?.column;
  if (line !== undefined && column !== undefined)
    return `${detail} at line ${line} column ${column}`;
  if (position !== undefined) return `${detail} at position ${position}`;
  return detail;
}

function jsonFailureDetail(detail: string, kind: string): string {
  if (KNOWN_JSON_FAILURE_DETAILS.has(detail)) return detail;
  if (detail.startsWith("Unexpected token")) return "Unexpected token";
  return kind;
}

async function writeSettingsDocument(
  target: string,
  document: SettingsObject,
  assertLockHeld: () => void,
): Promise<void> {
  const mode = await existingMode(target);
  const tempPath = path.join(
    path.dirname(target),
    `.${path.basename(target)}.${process.pid}.${randomUUID()}.tmp`,
  );
  const handle = await open(tempPath, "wx", mode);
  try {
    try {
      await handle.writeFile(`${JSON.stringify(document, null, 2)}\n`, "utf8");
      await handle.chmod(mode);
      await handle.sync();
    } finally {
      await handle.close();
    }
    assertLockHeld();
    await rename(tempPath, target);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

async function resolveWriteTarget(settingsPath: string): Promise<string> {
  try {
    return await realpath(settingsPath);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
  let target = settingsPath;
  for (let hop = 0; hop < MAX_SYMLINK_HOPS; hop += 1) {
    try {
      if (!(await lstat(target)).isSymbolicLink()) return target;
    } catch (error) {
      if (errorCode(error) === "ENOENT") return target;
      throw error;
    }
    target = path.resolve(path.dirname(target), await readlink(target));
  }
  throw new AgentSettingsInvalidError(`${settingsPath}: too many symbolic links`);
}

async function existingMode(target: string): Promise<number> {
  try {
    return (await stat(target)).mode & 0o777;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return NEW_FILE_MODE;
    throw error;
  }
}

function readSectionForWrite(
  document: SettingsObject | undefined,
  section: string,
): SettingsValue | undefined {
  const container = ownEntry(document ?? {}, CHOCO_PI_SETTINGS_KEY);
  if (container === undefined) return undefined;
  const sections = jsonObjectOf(container);
  if (sections === undefined) {
    throw new AgentSettingsInvalidError(`${CHOCO_PI_SETTINGS_KEY} is not a JSON object`);
  }
  return ownEntry(sections, section);
}

function withSection(
  document: SettingsObject | undefined,
  section: string,
  value: SettingsValue | undefined,
): SettingsObject {
  const base = document ?? {};
  const container = jsonObjectOf(ownEntry(base, CHOCO_PI_SETTINGS_KEY)) ?? {};
  const nextContainer = withEntries(container, { [section]: value });
  return withEntries(base, {
    [CHOCO_PI_SETTINGS_KEY]: Object.keys(nextContainer).length === 0 ? undefined : nextContainer,
  });
}

function withEntries(source: SettingsObject, patch: SettingsPatch): SettingsObject {
  const entries: Array<[string, SettingsValue]> = [];
  for (const [key, value] of Object.entries(source)) {
    const replacement = Object.hasOwn(patch, key) ? patch[key] : value;
    if (replacement !== undefined) entries.push([key, replacement]);
  }
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined && !Object.hasOwn(source, key)) entries.push([key, value]);
  }
  return Object.fromEntries(entries);
}

function withRestoredSections(settings: SettingsObject, stored: SettingsObject): SettingsObject {
  const sections = ownEntry(stored, CHOCO_PI_SETTINGS_KEY);
  if (sections === undefined) return settings;
  const entries = Object.entries(settings);
  const position = Math.min(Object.keys(stored).indexOf(CHOCO_PI_SETTINGS_KEY), entries.length);
  entries.splice(position, 0, [CHOCO_PI_SETTINGS_KEY, sections]);
  return Object.fromEntries(entries);
}

function cloneSettingsObject(source: SettingsObject): SettingsObject {
  return Object.fromEntries(
    Object.entries(source).map(([key, value]) => [key, cloneJsonData(value)]),
  );
}

function sameSettingsValue(
  left: SettingsValue | undefined,
  right: SettingsValue | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right;
  return JSON.stringify(left) === JSON.stringify(right);
}

function ownEntry(source: SettingsObject, key: string): SettingsValue | undefined {
  return Object.hasOwn(source, key) ? source[key] : undefined;
}

function sectionLabel(section: string): string {
  return `${CHOCO_PI_SETTINGS_KEY}.${section}`;
}

function assertSettingsValue(value: SettingsValue | undefined, label: string): void {
  if (value === undefined) return;
  const violation = describeJsonDataViolation(value);
  if (violation !== undefined) throw new TypeError(`${label} must be JSON data: ${violation}`);
}

function assertTopLevelSettings(settings: SettingsObject): void {
  assertSettingsValue(settings, "settings");
  if (jsonObjectOf(settings) === undefined) throw new TypeError("settings must be a JSON object");
  if (Object.hasOwn(settings, CHOCO_PI_SETTINGS_KEY))
    throw new TypeError(SECTIONS_WRITTEN_SEPARATELY);
}
