import { arr, bool, compile, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import {
  isProtocolDictionary,
  UnverifiedProtocolDictionarySchema,
  type ProtocolDictionary,
  type RuntimeGuard,
} from "../../tools/runtime-values.ts";

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import fsp from "node:fs/promises";
import * as path from "node:path";
import { FS_FAN_OUT_LIMIT, mapBounded } from "../bounded-map.ts";
import { getProjectDataDir, getProjectDataDirAsync } from "../file-utils.ts";
import { readJsonCache, readJsonCacheAsync } from "../json-cache-read.ts";
import { resolvePackagePath } from "../package-root.ts";
import { pathExists } from "../path-exists.ts";
import { writeFileAtomic, writeFileAtomicAsync } from "../atomic-write.ts";

export const CACHE_VERSION = "v7";

const BUNDLED_RULES_ROOT = resolvePackagePath(import.meta.url, "rules", "tree-sitter-queries");

function isBundledRuleFile(resolvedFile: string): boolean {
  return (
    resolvedFile === BUNDLED_RULES_ROOT || resolvedFile.startsWith(BUNDLED_RULES_ROOT + path.sep)
  );
}

const CachedQuerySchema = obj(
  {
    id: str(),
    name: str(),
    severity: str(),
    language: str(),
    message: str(),
    query: str(),
    metavars: arr(str()),
    post_filter: opt(str()),
    post_filter_params: opt(UnverifiedProtocolDictionarySchema),
    defect_class: opt(str()),
    inline_tier: opt(oneOf(["blocking", "warning", "review"])),
    skip_test_files: opt(bool()),
    has_fix: opt(bool()),
    fix_action: opt(str()),
    filePath: opt(str()),
  },
  { open: true },
);

const QueryCacheEntrySchema = obj(
  { version: str(), timestamp: num(), ruleHash: str(), queries: arr(CachedQuerySchema) },
  { open: true },
);
export interface QueryCacheEntry {
  version: string;
  timestamp: number;
  ruleHash: string;
  queries: Array<{
    id: string;
    name: string;
    severity: string;
    language: string;
    message: string;
    query: string;
    metavars: string[];
    post_filter?: string;
    post_filter_params?: ProtocolDictionary;
    defect_class?: string;
    inline_tier?: "blocking" | "warning" | "review";
    skip_test_files?: boolean;
    has_fix?: boolean;
    fix_action?: string;
    filePath?: string;
  }>;
}

const isQueryCacheRecord = compile(QueryCacheEntrySchema).check;

const isQueryCacheEntry: RuntimeGuard<QueryCacheEntry> = (value): value is QueryCacheEntry =>
  isQueryCacheRecord(value) &&
  value.queries.every(
    (query) =>
      query.post_filter_params === undefined || isProtocolDictionary(query.post_filter_params),
  );

interface RuleFileFingerprint {
  file: string;
  mtimeMs: number;
  size: number;
  content?: Buffer;
}

async function fingerprintRuleFile(file: string): Promise<RuleFileFingerprint | undefined> {
  const resolved = path.resolve(file);
  if (!(await pathExists(resolved))) return undefined;
  const stat = await fsp.stat(resolved);
  const content = isBundledRuleFile(resolved) ? undefined : await fsp.readFile(resolved);
  return { file, mtimeMs: stat.mtimeMs, size: stat.size, content };
}

function cacheFileIn(cacheDir: string, language: string): string {
  return path.join(cacheDir, `${language}-rules-${CACHE_VERSION}.json`);
}

export class RuleCache {
  private readonly cacheFile: string;
  private readonly cacheDir: string;
  private readonly language: string;

  constructor(language: string, rootDir = process.cwd(), resolvedCacheDir?: string) {
    this.language = language;
    this.cacheDir = resolvedCacheDir ?? path.join(getProjectDataDir(rootDir), "cache");
    this.cacheFile = cacheFileIn(this.cacheDir, language);
  }

  static async openAsync(language: string, rootDir = process.cwd()): Promise<RuleCache> {
    const cacheDir = path.join(await getProjectDataDirAsync(rootDir), "cache");
    return new RuleCache(language, rootDir, cacheDir);
  }

  private ensureCacheDir(): void {
    if (!fs.existsSync(this.cacheDir)) {
      fs.mkdirSync(this.cacheDir, { recursive: true });
    }
  }

  private computeRuleHash(ruleFiles: string[]): string {
    const hash = crypto.createHash("sha256");
    for (const file of ruleFiles.sort((a, b) => a.localeCompare(b))) {
      const resolved = path.resolve(file);
      if (!fs.existsSync(resolved)) continue;
      const stat = fs.statSync(resolved);
      hash.update(`${file}:${stat.mtimeMs}:${stat.size}`);
      if (!isBundledRuleFile(resolved)) {
        hash.update(fs.readFileSync(resolved));
      }
    }
    return hash.digest("hex").slice(0, 16);
  }

  private async computeRuleHashAsync(ruleFiles: string[]): Promise<string> {
    const ordered = ruleFiles.sort((a, b) => a.localeCompare(b));
    const fingerprints = await mapBounded(ordered, FS_FAN_OUT_LIMIT, fingerprintRuleFile);
    const hash = crypto.createHash("sha256");
    for (const fingerprint of fingerprints) {
      if (!fingerprint) continue;
      hash.update(`${fingerprint.file}:${fingerprint.mtimeMs}:${fingerprint.size}`);
      if (fingerprint.content) hash.update(fingerprint.content);
    }
    return hash.digest("hex").slice(0, 16);
  }

  get(ruleFiles: string[]): QueryCacheEntry | null {
    try {
      this.ensureCacheDir();
      if (!fs.existsSync(this.cacheFile)) return null;

      const currentHash = this.computeRuleHash(ruleFiles);
      const cached = readJsonCache<QueryCacheEntry>(this.cacheFile, (parsed) => {
        if (!isQueryCacheEntry(parsed)) return undefined;
        if (parsed.version !== CACHE_VERSION || parsed.ruleHash !== currentHash) return undefined;
        return parsed;
      });
      return cached ?? null;
    } catch {
      return null;
    }
  }

  async getAsync(ruleFiles: string[]): Promise<QueryCacheEntry | null> {
    try {
      await fsp.mkdir(this.cacheDir, { recursive: true });
      if (!(await pathExists(this.cacheFile))) return null;
      const currentHash = await this.computeRuleHashAsync(ruleFiles);
      const cached = await readJsonCacheAsync<QueryCacheEntry>(this.cacheFile, (parsed) => {
        if (!isQueryCacheEntry(parsed)) return undefined;
        if (parsed.version !== CACHE_VERSION || parsed.ruleHash !== currentHash) return undefined;
        return parsed;
      });
      return cached ?? null;
    } catch {
      return null;
    }
  }

  set(ruleFiles: string[], queries: QueryCacheEntry["queries"]): void {
    try {
      this.ensureCacheDir();
      const entry: QueryCacheEntry = {
        version: CACHE_VERSION,
        timestamp: Date.now(),
        ruleHash: this.computeRuleHash(ruleFiles),
        queries,
      };
      writeFileAtomic(this.cacheFile, JSON.stringify(entry, null, 2));
      this.pruneStaleVersions();
    } catch {}
  }

  async setAsync(ruleFiles: string[], queries: QueryCacheEntry["queries"]): Promise<void> {
    try {
      await fsp.mkdir(this.cacheDir, { recursive: true });
      const timestamp = Date.now();
      const entry: QueryCacheEntry = {
        version: CACHE_VERSION,
        timestamp,
        ruleHash: await this.computeRuleHashAsync(ruleFiles),
        queries,
      };
      await writeFileAtomicAsync(this.cacheFile, JSON.stringify(entry, null, 2));
      await this.pruneStaleVersionsAsync();
    } catch {}
  }

  private pruneStaleVersions(): void {
    const currentName = path.basename(this.cacheFile);
    const pattern = new RegExp(`^${this.language}-rules-v\\d+\\.json$`);
    let dirents: string[];
    try {
      dirents = fs.readdirSync(this.cacheDir);
    } catch {
      return;
    }
    for (const name of dirents) {
      if (name === currentName || !pattern.test(name)) continue;
      try {
        fs.unlinkSync(path.join(this.cacheDir, name));
      } catch {}
    }
  }

  private async pruneStaleVersionsAsync(): Promise<void> {
    let dirents: string[];
    try {
      dirents = await fsp.readdir(this.cacheDir);
    } catch {
      return;
    }
    const stale = dirents.filter((name) => this.isStaleVersionName(name));
    await mapBounded(stale, FS_FAN_OUT_LIMIT, (name) =>
      fsp.unlink(path.join(this.cacheDir, name)).catch(() => {}),
    );
  }

  private isStaleVersionName(name: string): boolean {
    const pattern = new RegExp(`^${this.language}-rules-v\\d+\\.json$`);
    return name !== path.basename(this.cacheFile) && pattern.test(name);
  }

  clear(): void {
    try {
      if (fs.existsSync(this.cacheFile)) {
        fs.unlinkSync(this.cacheFile);
      }
    } catch {}
  }

  async clearAsync(): Promise<void> {
    try {
      if (await pathExists(this.cacheFile)) {
        await fsp.unlink(this.cacheFile);
      }
    } catch {}
  }
}
