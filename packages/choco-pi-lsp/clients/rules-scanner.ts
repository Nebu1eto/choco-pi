import { readdir } from "node:fs/promises";
import * as path from "node:path";
import { pathExists } from "./path-exists.ts";

export interface ProjectRule {
  source: string;
  name: string;
  filePath: string;
  relativePath: string;
}

export interface RuleScanResult {
  rules: ProjectRule[];
  hasCustomRules: boolean;
}

const RULE_DIRS = [
  { dir: ".claude/rules", source: ".claude/rules" },
  { dir: ".agents/rules", source: ".agents/rules" },
];

const RULE_FILES = [
  { file: "CLAUDE.md", source: "root" },
  { file: "AGENTS.md", source: "root" },
  { file: ".cursorrules", source: "root" },
];

const RULES_SCAN_MAX_DEPTH = 8;
const RULES_SCAN_MAX_FILES = 500;

async function collectMarkdownFiles(
  dir: string,
  baseDir: string,
  depth: number,
  collected: { count: number },
  results: ProjectRule[],
): Promise<void> {
  if (depth > RULES_SCAN_MAX_DEPTH) return;
  if (!(await pathExists(dir))) return;

  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (collected.count >= RULES_SCAN_MAX_FILES) break;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectMarkdownFiles(fullPath, baseDir, depth + 1, collected, results);
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      collected.count += 1;
      results.push({
        source: path.relative(baseDir, dir) || path.basename(baseDir),
        name: entry.name,
        filePath: fullPath,
        relativePath: path.relative(baseDir, fullPath).replace(/\\/g, "/"),
      });
    }
  }
}

async function findMarkdownFilesAsync(dir: string): Promise<ProjectRule[]> {
  const results: ProjectRule[] = [];
  await collectMarkdownFiles(dir, dir, 0, { count: 0 }, results);
  return results;
}

export async function scanProjectRulesAsync(cwd: string): Promise<RuleScanResult> {
  const rules: ProjectRule[] = [];

  for (const { dir, source } of RULE_DIRS) {
    const dirPath = path.join(cwd, dir);
    if (!(await pathExists(dirPath))) continue;
    for (const rule of await findMarkdownFilesAsync(dirPath)) {
      rules.push({
        source,
        name: rule.name,
        filePath: rule.filePath,
        relativePath: `${dir}/${rule.relativePath}`,
      });
    }
  }

  for (const { file, source } of RULE_FILES) {
    const filePath = path.join(cwd, file);
    if (await pathExists(filePath)) {
      rules.push({ source, name: file, filePath, relativePath: file });
    }
  }

  return { rules, hasCustomRules: rules.length > 0 };
}
