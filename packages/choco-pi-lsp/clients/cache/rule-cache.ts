import { arr, bool, compile, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import {
  isProtocolDictionary,
  UnverifiedProtocolDictionarySchema,
  type ProtocolDictionary,
  type RuntimeGuard,
} from "../../tools/runtime-values.ts";

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { getProjectDataDir } from "../file-utils.ts";
import { readJsonCache } from "../json-cache-read.ts";
import { resolvePackagePath } from "../package-root.ts";
import { writeFileAtomic } from "../atomic-write.ts";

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

export class RuleCache {
  private readonly cacheFile: string;
  private readonly cacheDir: string;
  private readonly language: string;

  constructor(language: string, rootDir = process.cwd()) {
    this.language = language;
    this.cacheDir = path.join(getProjectDataDir(rootDir), "cache");
    this.cacheFile = path.join(this.cacheDir, `${language}-rules-${CACHE_VERSION}.json`);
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

  clear(): void {
    try {
      if (fs.existsSync(this.cacheFile)) {
        fs.unlinkSync(this.cacheFile);
      }
    } catch {}
  }
}
