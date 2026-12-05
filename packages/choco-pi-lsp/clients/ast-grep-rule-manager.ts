import { readdir, readFile } from "node:fs/promises";
import * as path from "node:path";
import type { RuleDescription } from "./ast-grep-types.ts";
import { pathExists } from "./path-exists.ts";

function parseRuleMessage(content: string): string | undefined {
  const msgMatch =
    /^message:\s*"([^"]+)"/m.exec(content) ??
    /^message:\s*'([^']+)'/m.exec(content) ??
    /^message:\s*(.+)$/m.exec(content);
  if (!msgMatch) return undefined;
  return (msgMatch[3] || msgMatch[2] || msgMatch[1]).trim();
}

async function findFirstExistingPath(candidates: readonly string[]): Promise<string | undefined> {
  for (const candidate of candidates) {
    if (await pathExists(candidate)) return candidate;
  }
  return undefined;
}

export class AstGrepRuleManager {
  private ruleDescriptions: Promise<Map<string, RuleDescription>> | null = null;
  private readonly ruleDir: string;
  private readonly log: (msg: string) => void;

  constructor(ruleDir: string, log: (msg: string) => void) {
    this.ruleDir = ruleDir;
    this.log = log;
  }

  loadRuleDescriptions(): Promise<Map<string, RuleDescription>> {
    this.ruleDescriptions ??= this.readRuleDescriptions();
    return this.ruleDescriptions;
  }

  private async readRuleDescriptions(): Promise<Map<string, RuleDescription>> {
    const descriptions = new Map<string, RuleDescription>();
    const possiblePaths = [
      path.join(this.ruleDir, "ast-grep-rules", "rules"),
      path.join(this.ruleDir, "rules"),
      this.ruleDir,
    ];

    const rulesPath = await findFirstExistingPath(possiblePaths);

    if (!rulesPath) {
      this.log(`Rule descriptions: no rules directory found in ${possiblePaths.join(", ")}`);
      return descriptions;
    }

    try {
      const files = (await readdir(rulesPath)).filter((f) => f.endsWith(".yml"));
      this.log(`Loaded ${files.length} rule descriptions from ${rulesPath}`);
      for (const file of files) {
        const filePath = path.join(rulesPath, file);
        const content = await readFile(filePath, "utf-8");
        const rule = this.parseRuleYaml(content);
        if (rule) {
          descriptions.set(rule.id, rule);
        }
      }
    } catch (err) {
      this.log(
        `Failed to load rule descriptions: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    return descriptions;
  }

  private parseRuleYaml(content: string): RuleDescription | null {
    const id = /^id:\s*(.+)$/m.exec(content)?.[1].trim();
    const message = parseRuleMessage(content);
    const sevMatch = /^severity:\s*(.+)$/m.exec(content);
    const severity = sevMatch ? this.mapSeverity(sevMatch[1].trim()) : undefined;
    if (!id || !message || !severity) return null;

    const rule: RuleDescription = { id, message, severity };

    const noteMatch = /^note:\s*\|([\s\S]*?)(?=^\w|\n\n|\nrule:)/m.exec(content);
    if (noteMatch) {
      rule.note = noteMatch[1]
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .join(" ");
    }

    const gradeMatch = /Grade\s+(\d+\.\d+)/i.exec(content);
    if (gradeMatch) rule.grade = parseFloat(gradeMatch[1]);

    const fixMatch = /^fix:\s*\|?([\s\S]*?)(?=^\w|^rule:|Z)/m.exec(content);
    if (fixMatch) {
      rule.fix = fixMatch[1]
        .split(/\r?\n/)
        .map((line) => line.replace(/^\s*\|?\s*/, ""))
        .filter((line) => line.length > 0)
        .join("\n");
    }

    return rule;
  }

  private mapSeverity(severity: string): RuleDescription["severity"] {
    const lower = severity.toLowerCase();
    if (lower === "error") return "error";
    if (lower === "warning") return "warning";
    if (lower === "info") return "info";
    return "hint";
  }
}
