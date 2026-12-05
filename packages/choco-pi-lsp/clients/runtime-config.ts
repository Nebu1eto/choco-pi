import { toPositiveFinite } from "./env-utils.ts";
import {
  loadPiLensGlobalConfig,
  type PiLensGlobalConfig,
  readPiLensGlobalConfigAsync,
} from "./lsp-config.ts";

let _runnerTimeoutFloorCache: number | undefined;
let runnerTimeoutFloorGeneration = 0;

function runnerTimeoutFloorFrom(config: PiLensGlobalConfig | undefined): number {
  const configFloor = toPositiveFinite(config?.dispatch?.runnerTimeoutFloorMs);
  const envFloor = toPositiveFinite(process.env.CHOCO_PI_LSP_RUNNER_TIMEOUT_FLOOR_MS);
  return Math.max(configFloor, envFloor, 0);
}

export function getRunnerTimeoutFloorMs(): number {
  if (_runnerTimeoutFloorCache !== undefined) return _runnerTimeoutFloorCache;
  _runnerTimeoutFloorCache = runnerTimeoutFloorFrom(loadPiLensGlobalConfig());
  return _runnerTimeoutFloorCache;
}

export async function getRunnerTimeoutFloorMsAsync(): Promise<number> {
  if (_runnerTimeoutFloorCache !== undefined) return _runnerTimeoutFloorCache;
  const generation = runnerTimeoutFloorGeneration;
  const floor = runnerTimeoutFloorFrom(await readPiLensGlobalConfigAsync());
  if (generation !== runnerTimeoutFloorGeneration) return floor;
  _runnerTimeoutFloorCache ??= floor;
  return _runnerTimeoutFloorCache;
}

export function _resetRunnerTimeoutFloorCacheForTests(): void {
  _runnerTimeoutFloorCache = undefined;
  runnerTimeoutFloorGeneration++;
}

export const RUNTIME_CONFIG = {
  pipeline: {
    lspMaxFileBytes: 2 * 1024 * 1024,
    lspMaxFileLines: 5000,
    cascadeMaxFiles: 5,
    cascadeMaxDiagnosticsPerFile: 20,
    lspSpawnBudgetMs: 5_000,
  },
  dispatch: {
    runnerTimeoutMs: 30_000,
  },
  crashNotice: {
    alwaysShowFirstN: 2,
    showEveryNth: 5,
  },
  reviewGraph: {
    maxFiles: 1_000,
    maxFileBytes: 1 * 1024 * 1024,
  },
  turnEnd: {
    maxLines: 20,
    maxChars: 1000,
  },
} as const;
