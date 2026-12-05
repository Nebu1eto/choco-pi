import { BoundedLruCache } from "./bounded-cache.ts";

import * as fs from "node:fs";
import { readdir, stat } from "node:fs/promises";
import * as path from "node:path";
import { toPositiveFinite } from "./env-utils.ts";
import { normalizeFilePath } from "./path-utils.ts";

export const DEFAULT_SLOW_FS_THRESHOLD_US = 500;

const PROBE_SAMPLE_CAP = 15;

export interface SlowFsProbeResult {
  slow: boolean;
  medianStatMicros: number;
  samples: number;
}

function resolveThresholdMicros(): number {
  const envValue = toPositiveFinite(process.env.CHOCO_PI_LSP_SLOW_FS_THRESHOLD_US);
  return envValue > 0 ? envValue : DEFAULT_SLOW_FS_THRESHOLD_US;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

export function probeSlowFs(rootDir: string): SlowFsProbeResult {
  try {
    const resolvedRoot = path.resolve(rootDir);
    const entries = fs.readdirSync(resolvedRoot).slice(0, PROBE_SAMPLE_CAP);
    if (entries.length === 0) {
      return { slow: false, medianStatMicros: 0, samples: 0 };
    }

    const samplesMicros: number[] = [];
    for (const entry of entries) {
      const fullPath = path.join(resolvedRoot, entry);
      const startedAt = process.hrtime.bigint();
      try {
        fs.statSync(fullPath);
      } catch {
        continue;
      }
      const elapsedNs = process.hrtime.bigint() - startedAt;
      samplesMicros.push(Number(elapsedNs) / 1000);
    }
    return verdictFromSamples(samplesMicros);
  } catch {
    return { slow: false, medianStatMicros: 0, samples: 0 };
  }
}

function verdictFromSamples(samplesMicros: number[]): SlowFsProbeResult {
  if (samplesMicros.length === 0) {
    return { slow: false, medianStatMicros: 0, samples: 0 };
  }
  const medianStatMicros = median(samplesMicros);
  return {
    slow: medianStatMicros > resolveThresholdMicros(),
    medianStatMicros,
    samples: samplesMicros.length,
  };
}

async function timedStatMicros(fullPath: string): Promise<number | undefined> {
  const startedAt = process.hrtime.bigint();
  try {
    await stat(fullPath);
  } catch {
    return undefined;
  }
  return Number(process.hrtime.bigint() - startedAt) / 1000;
}

export async function probeSlowFsAsync(rootDir: string): Promise<SlowFsProbeResult> {
  try {
    const resolvedRoot = path.resolve(rootDir);
    const entries = (await readdir(resolvedRoot)).slice(0, PROBE_SAMPLE_CAP);
    const samplesMicros: number[] = [];
    for (const entry of entries) {
      const elapsedMicros = await timedStatMicros(path.join(resolvedRoot, entry));
      if (elapsedMicros !== undefined) samplesMicros.push(elapsedMicros);
    }
    return verdictFromSamples(samplesMicros);
  } catch {
    return { slow: false, medianStatMicros: 0, samples: 0 };
  }
}

const slowFsVerdictCache = new BoundedLruCache<string, SlowFsProbeResult>(32);
const inFlightSlowFsProbes = new Map<string, Promise<SlowFsProbeResult>>();

function overriddenSlowFsVerdict(): SlowFsProbeResult | undefined {
  if (process.env.CHOCO_PI_LSP_ALLOW_SLOW_FS_SCAN === "1") {
    return { slow: false, medianStatMicros: 0, samples: 0 };
  }
  if (process.env.CHOCO_PI_LSP_FORCE_SLOW_FS === "1") {
    return { slow: true, medianStatMicros: 0, samples: 0 };
  }
  return undefined;
}

export function getSlowFsVerdict(cwd: string): SlowFsProbeResult {
  const overridden = overriddenSlowFsVerdict();
  if (overridden) return overridden;

  const key = normalizeFilePath(path.resolve(cwd));
  const cached = slowFsVerdictCache.get(key);
  if (cached) return cached;

  const result = probeSlowFs(cwd);
  slowFsVerdictCache.set(key, result);
  return result;
}

export function isSlowFs(cwd: string): boolean {
  return getSlowFsVerdict(cwd).slow;
}

export function getSlowFsVerdictAsync(cwd: string): Promise<SlowFsProbeResult> {
  const overridden = overriddenSlowFsVerdict();
  if (overridden) return Promise.resolve(overridden);

  const key = normalizeFilePath(path.resolve(cwd));
  const cached = slowFsVerdictCache.get(key);
  if (cached) return Promise.resolve(cached);
  const inFlight = inFlightSlowFsProbes.get(key);
  if (inFlight) return inFlight;

  const probe = probeSlowFsAsync(cwd).then((result) => {
    if (inFlightSlowFsProbes.get(key) === probe) {
      inFlightSlowFsProbes.delete(key);
      slowFsVerdictCache.set(key, result);
    }
    return result;
  });
  inFlightSlowFsProbes.set(key, probe);
  return probe;
}

export async function isSlowFsAsync(cwd: string): Promise<boolean> {
  return (await getSlowFsVerdictAsync(cwd)).slow;
}

export function _resetSlowFsForTests(): void {
  slowFsVerdictCache.clear();
  inFlightSlowFsProbes.clear();
}

export const SLOW_FS_REDUCED_MAX_FILES = 500;

export function slowFsDegradationNotice(): string {
  return "slow filesystem detected (set CHOCO_PI_LSP_ALLOW_SLOW_FS_SCAN=1 to override)";
}
