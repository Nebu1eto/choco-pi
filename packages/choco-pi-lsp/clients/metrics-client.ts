import { createSubsystemLogger } from "./extension-log.ts";
import fsp from "node:fs/promises";
import * as path from "node:path";
import { FS_FAN_OUT_LIMIT, mapBounded } from "./bounded-map.ts";

const MISSING_PATH_CODES: ReadonlySet<unknown> = new Set(["ENOENT", "ENOTDIR"]);

async function readIfPresent(filePath: string): Promise<string | undefined> {
  try {
    return await fsp.readFile(filePath, "utf-8");
  } catch (error) {
    if (error instanceof Error && "code" in error && MISSING_PATH_CODES.has(error.code)) {
      return undefined;
    }
    throw error;
  }
}

export interface FileMetrics {
  filePath: string;
  totalLines: number;
  entropyStart: number;
  entropyCurrent: number;
  entropyDelta: number;
}

interface EntropyDelta {
  file: string;
  start: number;
  current: number;
  delta: number;
}

export interface SessionMetrics {
  filesModified: number;
  avgEntropyDelta: number;
  fileDetails: Map<string, FileMetrics>;
}

export class MetricsClient {
  private readonly log: (msg: string) => void;
  private readonly fileBaselines: Map<string, { content: string; entropy: number }> = new Map();

  constructor(verbose = false) {
    this.log = verbose ? createSubsystemLogger("metrics") : () => {};
  }

  async recordBaseline(filePath: string): Promise<void> {
    const absolutePath = path.resolve(filePath);
    if (this.fileBaselines.has(absolutePath)) return;
    const content = await readIfPresent(absolutePath);
    if (content === undefined || this.fileBaselines.has(absolutePath)) return;
    const entropy = this.calculateEntropy(content);
    this.fileBaselines.set(absolutePath, { content, entropy });

    this.log(`Baseline recorded: ${path.basename(filePath)} (entropy: ${entropy.toFixed(2)})`);
  }

  async getFileMetrics(filePath: string): Promise<FileMetrics | null> {
    const absolutePath = path.resolve(filePath);
    const baseline = this.fileBaselines.get(absolutePath);
    if (!baseline) return null;

    const currentContent = await readIfPresent(absolutePath);
    if (currentContent === undefined) return null;
    const totalLines = currentContent.split("\n").length;

    const entropyCurrent = this.calculateEntropy(currentContent);
    const entropyDelta = entropyCurrent - baseline.entropy;

    return {
      filePath: path.relative(process.cwd(), absolutePath),
      totalLines,
      entropyStart: baseline.entropy,
      entropyCurrent,
      entropyDelta,
    };
  }

  async getEntropyDeltas(): Promise<EntropyDelta[]> {
    const baselines = [...this.fileBaselines];
    const contents = await mapBounded(baselines, FS_FAN_OUT_LIMIT, ([filePath]) =>
      readIfPresent(filePath),
    );
    const results: EntropyDelta[] = [];
    baselines.forEach(([filePath, baseline], position) => {
      const content = contents[position];
      if (content === undefined) return;
      const current = this.calculateEntropy(content);
      results.push({
        file: path.relative(process.cwd(), filePath),
        start: baseline.entropy,
        current,
        delta: current - baseline.entropy,
      });
    });
    return results.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
  }

  calculateEntropy(text: string): number {
    if (text.length === 0) return 0;

    const freq = new Map<string, number>();
    for (const char of text) {
      freq.set(char, (freq.get(char) ?? 0) + 1);
    }

    let entropy = 0;
    const len = text.length;
    for (const count of freq.values()) {
      const p = count / len;
      if (p > 0) {
        entropy -= p * Math.log2(p);
      }
    }

    return entropy;
  }

  reset(): void {
    this.fileBaselines.clear();
    this.log("Session metrics reset");
  }
}
