import { readdir, readFile, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { FigmaRecord } from "./figma-values.ts";

export interface CodeConnectScanOptions {
  fileKey: string;
  nodeId?: string;
  componentKey?: string;
  rootDir?: string;
  cwd: string;
  maxMatches?: number;
  maxFiles?: number;
  maxFileBytes?: number;
}

export interface CodeConnectMatch extends FigmaRecord {
  path: string;
  line: number;
  kind:
    | "figma-connect"
    | "figma-config"
    | "figma-file-reference"
    | "figma-node-reference"
    | "component-key-reference";
  preview: string;
}

export interface CodeConnectScanResult extends FigmaRecord {
  rootDir: string;
  matches: CodeConnectMatch[];
  metadata: { truncated: boolean; truncatedReasons: string[]; nextSteps: string[] };
}

const IGNORE_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  ".git",
  "coverage",
  ".next",
  ".turbo",
  ".cache",
]);
const DEFAULT_MAX_MATCHES = 40;
const DEFAULT_MAX_FILES = 1500;
const DEFAULT_MAX_FILE_BYTES = 300_000;

function isScannedDirectory(name: string): boolean {
  if (IGNORE_DIRS.has(name)) return false;
  return !name.startsWith(".") || name.startsWith(".figma");
}

class CodeConnectScan {
  readonly matches: CodeConnectMatch[] = [];
  readonly truncatedReasons: string[] = [];
  private filesSeen = 0;
  private readonly options: CodeConnectScanOptions;
  private readonly rootDir: string;
  private readonly maxMatches: number;
  private readonly maxFiles: number;
  private readonly maxFileBytes: number;
  private readonly normalizedNodeId: string | undefined;
  private readonly urlNodeId: string | undefined;

  constructor(options: CodeConnectScanOptions, rootDir: string) {
    this.options = options;
    this.rootDir = rootDir;
    this.maxMatches = clampInteger(options.maxMatches ?? DEFAULT_MAX_MATCHES, 1, 200);
    this.maxFiles = clampInteger(options.maxFiles ?? DEFAULT_MAX_FILES, 1, 10_000);
    this.maxFileBytes = clampInteger(
      options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
      1_000,
      2_000_000,
    );
    this.normalizedNodeId = options.nodeId?.replace(/-/g, ":");
    this.urlNodeId = this.normalizedNodeId?.replace(/:/g, "-");
  }

  async scanDir(dir: string): Promise<void> {
    if (this.filesSeen >= this.maxFiles || this.matches.length >= this.maxMatches) return;
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (isScannedDirectory(entry.name)) await this.scanDir(join(dir, entry.name));
        continue;
      }
      if (!entry.isFile() || !isLikelySource(entry.name)) continue;
      const keepScanning = await this.scanSourceFile(join(dir, entry.name));
      if (!keepScanning) return;
    }
  }

  private async scanSourceFile(filePath: string): Promise<boolean> {
    this.filesSeen += 1;
    if (this.filesSeen > this.maxFiles) {
      this.truncatedReasons.push(`Scanned file cap ${this.maxFiles} reached.`);
      return false;
    }
    const info = await stat(filePath);
    if (info.size > this.maxFileBytes) return true;
    await this.scanFile(filePath);
    if (this.matches.length < this.maxMatches) return true;
    this.truncatedReasons.push(
      `Reached max_matches ${this.maxMatches}; additional matches were omitted.`,
    );
    return false;
  }

  private async scanFile(filePath: string): Promise<void> {
    const text = await readFile(filePath, "utf8");
    const lines = text.split(/\r?\n/);
    lines.forEach((line, index) => {
      const kinds = classify(
        line,
        filePath,
        this.options.fileKey,
        this.normalizedNodeId,
        this.urlNodeId,
        this.options.componentKey,
      );
      for (const kind of kinds) {
        if (this.matches.length < this.maxMatches)
          this.matches.push({
            path: relative(this.rootDir, filePath),
            line: index + 1,
            kind,
            preview: line.trim().slice(0, 240),
          });
      }
    });
  }
}

export async function findCodeConnectMapping(
  options: CodeConnectScanOptions,
): Promise<CodeConnectScanResult> {
  const rootDir = resolveRoot(options.cwd, options.rootDir);
  const scan = new CodeConnectScan(options, rootDir);
  await scan.scanDir(rootDir);
  const { matches, truncatedReasons } = scan;
  const nextSteps = matches.length
    ? ["Open matched files to inspect local component props and implementation conventions."]
    : [
        "No local Code Connect mapping was found; use Figma implementation context and existing component search next.",
      ];
  if (truncatedReasons.length)
    nextSteps.push("Narrow root_dir or raise max_matches if you expect more mappings.");
  return {
    rootDir,
    matches,
    metadata: {
      truncated: truncatedReasons.length > 0,
      truncatedReasons: [...new Set(truncatedReasons)],
      nextSteps,
    },
  };
}

function classify(
  line: string,
  filePath: string,
  fileKey: string,
  nodeId?: string,
  urlNodeId?: string,
  componentKey?: string,
): Array<CodeConnectMatch["kind"]> {
  const lowerPath = filePath.toLowerCase();
  const kinds: Array<CodeConnectMatch["kind"]> = [];
  if (/figma\.connect\s*\(/.test(line)) kinds.push("figma-connect");
  if (
    (/figma\.config\.|figma\.config\.(js|ts|mjs|cjs)$/.test(line) ||
      lowerPath.includes("figma.config.") ||
      lowerPath.includes(".figma.")) &&
    line.trim()
  )
    kinds.push("figma-config");
  if (line.includes(fileKey)) kinds.push("figma-file-reference");
  if (nodeId && (line.includes(nodeId) || (urlNodeId && line.includes(urlNodeId))))
    kinds.push("figma-node-reference");
  if (componentKey && line.includes(componentKey)) kinds.push("component-key-reference");
  return kinds;
}

function resolveRoot(cwd: string, rootDir?: string): string {
  if (!rootDir) return cwd;
  const resolved = isAbsolute(rootDir) ? resolve(rootDir) : resolve(cwd, rootDir);
  const cwdResolved = resolve(cwd);
  if (resolved !== cwdResolved && !resolved.startsWith(`${cwdResolved}/`))
    throw new Error("root_dir must be inside the current working directory.");
  return resolved;
}

function isLikelySource(name: string): boolean {
  return /(?:figma\.config\..*|\.figma\..*|\.(tsx?|jsx?|vue|svelte|mdx?|json|ya?ml))$/i.test(name);
}

function clampInteger(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.trunc(value)));
}
