import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import * as path from "node:path";
import { getAstGrepRuleSourcesAsync } from "../sgconfig.ts";

const RULE_FILE_SUFFIX = /-([a-z0-9]+)\.ya?ml$/i;

function addRuleFileSuffix(suffixes: Set<string>, fileName: string): void {
  const match = RULE_FILE_SUFFIX.exec(fileName);
  if (match) suffixes.add(match[1].toLowerCase());
}

async function readDirEntries(dir: string): Promise<Dirent[] | undefined> {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch {
    return undefined;
  }
}

async function collectRuleIdLanguageSuffixes(dir: string, suffixes: Set<string>): Promise<void> {
  const entries = await readDirEntries(dir);
  for (const entry of entries ?? []) {
    if (entry.isDirectory()) {
      await collectRuleIdLanguageSuffixes(path.join(dir, entry.name), suffixes);
    } else {
      addRuleFileSuffix(suffixes, entry.name);
    }
  }
}

export async function deriveRuleIdLanguageSuffixes(ruleRoot: string): Promise<Set<string>> {
  const suffixes = new Set<string>();
  await collectRuleIdLanguageSuffixes(ruleRoot, suffixes);
  return suffixes;
}

async function bundledCodeRabbitRuleRoot(): Promise<string | undefined> {
  const sources = await getAstGrepRuleSourcesAsync();
  return sources.find((source) => source.origin === "bundled" && source.tier === "secondary")?.dir;
}

const DEFAULT_RULE_ID_LANGUAGE_SUFFIX = "js";

function withDefaultSuffix(derived: Iterable<string>): ReadonlySet<string> {
  return new Set([DEFAULT_RULE_ID_LANGUAGE_SUFFIX, ...derived]);
}

const UNLOADED_SUFFIXES: ReadonlySet<string> = withDefaultSuffix([]);

let loadedSuffixes: ReadonlySet<string> | undefined;
let suffixesLoad: Promise<ReadonlySet<string>> | undefined;

async function readRuleIdLanguageSuffixes(): Promise<ReadonlySet<string>> {
  const ruleRoot = await bundledCodeRabbitRuleRoot();
  const derived = ruleRoot ? await deriveRuleIdLanguageSuffixes(ruleRoot) : [];
  loadedSuffixes ??= withDefaultSuffix(derived);
  return loadedSuffixes;
}

export function loadRuleIdLanguageSuffixes(): Promise<ReadonlySet<string>> {
  if (loadedSuffixes) return Promise.resolve(loadedSuffixes);
  suffixesLoad ??= readRuleIdLanguageSuffixes();
  return suffixesLoad;
}

function currentRuleIdLanguageSuffixes(): ReadonlySet<string> {
  if (loadedSuffixes) return loadedSuffixes;
  loadRuleIdLanguageSuffixes().catch(() => {});
  return UNLOADED_SUFFIXES;
}

export function normalizeRuleId(ruleId: string): string {
  const normalized = ruleId.replace(/^ast-grep:/, "");
  for (const suffix of currentRuleIdLanguageSuffixes()) {
    if (normalized.endsWith(`-${suffix}`)) {
      return normalized.slice(0, -(suffix.length + 1));
    }
  }
  return normalized;
}
