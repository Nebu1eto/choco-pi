import { readFile, realpath } from "node:fs/promises";
import { resolve } from "node:path";

import type { Api, Model, RetryPolicy } from "@earendil-works/pi-ai";
import { CONFIG_DIR_NAME, getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import { readChocoPiSectionResult } from "@choco-pi/shared/agent-settings";
import { readRegisteredCodexCompactionSnapshot } from "@choco-pi/shared/codex-compaction-contract";

import {
  isBoolean,
  isRuntimeRecord,
  isRuntimeArray,
  isString,
  type RuntimeValue,
} from "./guards.ts";
import type { CodexCompactionSnapshot } from "./ownership.ts";

export interface CompactionSessionState {
  readonly generation: number;
  readonly retryPolicy: RetryPolicy | undefined;
  readonly codexCompaction: CodexCompactionSnapshot | undefined;
  readonly compactionPolicy?: HostCompactionPolicyReader | undefined;
}

export type SessionStateReader = () => CompactionSessionState;

export function readRetryPolicy(cwd: string): RetryPolicy {
  return readHostSettings(cwd).retryPolicy;
}

export interface HostCompactionPolicy {
  readonly keepRecentTokens: number;
  readonly reserveTokens: number;
}

export type HostCompactionPolicyReader = (
  model: Pick<Model<Api>, "provider" | "id"> | undefined,
) => HostCompactionPolicy;

export interface HostSettingsSnapshot {
  readonly retryPolicy: RetryPolicy;
  readonly compactionPolicy: HostCompactionPolicyReader;
}

function hostSettingsFrom(settings: SettingsManager): HostSettingsSnapshot {
  const retry = settings.getRetrySettings();
  return {
    retryPolicy: {
      enabled: retry.enabled,
      maxRetries: retry.maxRetries,
      baseDelayMs: retry.baseDelayMs,
      maxAgentDelayMs: retry.maxAgentDelayMs,
    },
    compactionPolicy: (model) => {
      const compaction = settings.getCompactionSettings(model);
      return {
        keepRecentTokens: compaction.keepRecentTokens,
        reserveTokens: compaction.reserveTokens,
      };
    },
  };
}

export function readHostSettings(cwd: string): HostSettingsSnapshot {
  return hostSettingsFrom(SettingsManager.create(cwd, getAgentDir()));
}

export async function readCodexCompactionSnapshot(
  cwd: string,
  projectTrusted: boolean,
): Promise<CodexCompactionSnapshot> {
  const registered = readRegisteredCodexCompactionSnapshot({ cwd, projectTrusted });
  if (registered !== undefined) {
    return {
      responsesCompaction: registered.responsesCompaction,
      additionalProviders: [...registered.additionalProviders],
    };
  }
  return readCodexConfigFiles(cwd, projectTrusted);
}

const CODEX_CONFIG_BASENAME = "choco-pi-codex.json";
const CODEX_SETTINGS_SECTION = "codex";
const LEGACY_MIGRATED_SUFFIX = ".migrated";
const DEFAULT_RESPONSES_COMPACTION = false;

interface CodexConfigLayer {
  responsesCompaction?: boolean;
  additionalProviders?: string[];
}

async function readCodexConfigFiles(
  cwd: string,
  projectTrusted: boolean,
): Promise<CodexCompactionSnapshot> {
  const agentDir = getAgentDir();
  const globalPath = resolve(agentDir, CODEX_CONFIG_BASENAME);
  const projectPath = resolve(cwd, CONFIG_DIR_NAME, CODEX_CONFIG_BASENAME);
  const layers = [await readGlobalCodexConfigLayer(agentDir, globalPath)];
  if (
    projectTrusted &&
    projectPath !== globalPath &&
    !(await projectLayerAliasesGlobal(projectPath, globalPath))
  ) {
    layers.push(await readCodexConfigLayer(projectPath));
  }
  let responsesCompaction = DEFAULT_RESPONSES_COMPACTION;
  let additionalProviders: string[] = [];
  for (const layer of layers) {
    if (layer.responsesCompaction !== undefined) responsesCompaction = layer.responsesCompaction;
    if (layer.additionalProviders !== undefined) additionalProviders = layer.additionalProviders;
  }
  return { responsesCompaction, additionalProviders };
}

async function projectLayerAliasesGlobal(
  projectPath: string,
  legacyPath: string,
): Promise<boolean> {
  const [current, migrated] = await Promise.all([
    pathsAliasSameFile(projectPath, legacyPath),
    pathsAliasSameFile(projectPath, `${legacyPath}${LEGACY_MIGRATED_SUFFIX}`),
  ]);
  return current || migrated;
}

async function pathsAliasSameFile(first: string, second: string): Promise<boolean> {
  try {
    const [firstReal, secondReal] = await Promise.all([realpath(first), realpath(second)]);
    return firstReal === secondReal;
  } catch {
    return false;
  }
}

async function readGlobalCodexConfigLayer(
  agentDir: string,
  legacyPath: string,
): Promise<CodexConfigLayer> {
  const read = await readChocoPiSectionResult(agentDir, CODEX_SETTINGS_SECTION);
  if (read.kind === "absent") return readCodexConfigLayer(legacyPath);
  return read.kind === "ok" ? codexConfigLayer(read.value) : {};
}

async function readCodexConfigLayer(path: string): Promise<CodexConfigLayer> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, "utf8"));
  } catch {
    return {};
  }
  return codexConfigLayer(parsed);
}

function codexConfigLayer(parsed: RuntimeValue): CodexConfigLayer {
  if (!isRuntimeRecord(parsed)) return {};
  const layer: CodexConfigLayer = {};
  const compaction = parsed.compaction;
  if (isRuntimeRecord(compaction)) {
    const responsesCompaction = compaction.responsesCompaction;
    if (isBoolean(responsesCompaction)) layer.responsesCompaction = responsesCompaction;
  }
  const scope = parsed.scope;
  if (isRuntimeRecord(scope) && Object.hasOwn(scope, "additionalProviders")) {
    layer.additionalProviders = providerList(scope.additionalProviders);
  }
  return layer;
}

function providerList(value: RuntimeValue): string[] {
  if (!isRuntimeArray(value)) return [];
  const providers = new Set<string>();
  for (const entry of value) {
    if (!isString(entry)) continue;
    const provider = entry.trim().toLowerCase();
    if (provider.length > 0) providers.add(provider);
  }
  return [...providers];
}
