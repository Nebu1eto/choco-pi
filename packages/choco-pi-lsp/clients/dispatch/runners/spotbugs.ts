import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BoundedLruCache } from "../../bounded-cache.ts";
import { safeSpawnAsync } from "../../safe-spawn.ts";
import { findCompiledClassesDirAsync } from "../../tool-policy.ts";
import { PRIORITY } from "../priorities.ts";
import type {
  DefectClass,
  Diagnostic,
  DispatchContext,
  RunnerDefinition,
  RunnerResult,
} from "../types.ts";
import { nonEmpty } from "../utils/falsy-fallback.ts";
import { createAvailabilityChecker, resolveAvailableOrInstall } from "./utils/runner-helpers.ts";

const java = createAvailabilityChecker("java", ".exe", ["-version"]);
const spotbugs = createAvailabilityChecker("spotbugs", ".bat", ["-version"]);

const MAX_DIAGNOSTICS = 50;
const MAX_XML_BYTES = 4 * 1024 * 1024;

interface SpotbugsCacheEntry {
  signature: string;
  diagnostics: Diagnostic[];
}
const scanCache = new BoundedLruCache<string, SpotbugsCacheEntry>(32);

export function _resetSpotbugsCacheForTests(): void {
  scanCache.clear();
}

interface ClassFileStats {
  count: number;
  newest: number;
}

async function readDirEntries(dir: string): Promise<fs.Dirent[]> {
  try {
    return await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function recordClassFile(stats: ClassFileStats, filePath: string): Promise<void> {
  stats.count++;
  try {
    const { mtimeMs } = await fs.promises.stat(filePath);
    if (mtimeMs > stats.newest) stats.newest = mtimeMs;
  } catch {}
}

async function classesSignature(classesDir: string): Promise<string> {
  const stats: ClassFileStats = { count: 0, newest: 0 };
  const stack = [classesDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (!dir) break;
    for (const entry of await readDirEntries(dir)) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && entry.name.endsWith(".class")) {
        await recordClassFile(stats, full);
      }
    }
  }
  return `${stats.count}:${stats.newest}`;
}

function mapCategory(category: string): DefectClass {
  switch (category.toUpperCase()) {
    case "CORRECTNESS":
    case "MT_CORRECTNESS":
      return "correctness";
    case "SECURITY":
      return "safety";
    case "PERFORMANCE":
    case "BAD_PRACTICE":
    case "STYLE":
    case "I18N":
    case "EXPERIMENTAL":
      return "style";
    default:
      return "correctness";
  }
}

function mapSeverity(priority: string): Diagnostic["severity"] {
  switch (priority) {
    case "1":
      return "error";
    case "3":
      return "info";
    default:
      return "warning";
  }
}

function attr(attrs: string, name: string): string | undefined {
  const m = new RegExp(`\\b${name}="([^"]*)"`).exec(attrs);
  return m ? m[1] : undefined;
}

function firstSentence(text: string): string {
  const trimmed = text.replace(/\s+/g, " ").trim();
  const dot = trimmed.indexOf(". ");
  return (dot > 0 ? trimmed.slice(0, dot + 1) : trimmed).slice(0, 300);
}

interface SpotbugsSourceLocation {
  filePath: string;
  line: number;
}

function primarySourceLocation(body: string): SpotbugsSourceLocation | undefined {
  let location: SpotbugsSourceLocation | undefined;
  const slRe = /<SourceLine\b([^>]*?)\/?>/g;
  let sl: RegExpExecArray | null;
  while ((sl = slRe.exec(body)) !== null) {
    const slAttrs = sl[1];
    const start = attr(slAttrs, "start");
    const sourcepath = attr(slAttrs, "sourcepath");
    const sourcefile = attr(slAttrs, "sourcefile");
    const filePath = nonEmpty(sourcepath) ?? sourcefile;
    if (!start || !filePath) continue;
    location = { filePath, line: Number(start) || 1 };
    if (attr(slAttrs, "primary") === "true") break;
  }
  return location;
}

const MESSAGE_PATTERNS = {
  LongMessage: /<LongMessage>([\s\S]*?)<\/LongMessage>/,
  ShortMessage: /<ShortMessage>([\s\S]*?)<\/ShortMessage>/,
} as const;

function taggedText(body: string, tag: keyof typeof MESSAGE_PATTERNS): string {
  const match = MESSAGE_PATTERNS[tag].exec(body);
  return match ? decodeXmlEntities(match[1].trim()) : "";
}

function spotbugsDiagnostic(
  headAttrs: string,
  body: string,
  location: SpotbugsSourceLocation,
  index: number,
): Diagnostic {
  const type = nonEmpty(attr(headAttrs, "type")) ?? "SPOTBUGS";
  const priority = nonEmpty(attr(headAttrs, "priority")) ?? "2";
  const category = nonEmpty(attr(headAttrs, "category")) ?? "CORRECTNESS";
  const longMsg = taggedText(body, "LongMessage");
  const message = taggedText(body, "ShortMessage") || longMsg || type;
  const fixSuggestion = longMsg ? firstSentence(longMsg) : undefined;
  return {
    id: `spotbugs:${type}:${path.basename(location.filePath)}:${location.line}:${index}`,
    message: `[${type}] ${message}`,
    filePath: location.filePath,
    line: location.line,
    column: 1,
    severity: mapSeverity(priority),
    semantic: "warning",
    tool: "spotbugs",
    rule: type,
    defectClass: mapCategory(category),
    fixable: false,
    autoFixAvailable: false,
    fixKind: fixSuggestion ? "suggestion" : undefined,
    fixSuggestion,
  };
}

export function parseSpotbugsXml(raw: string): Diagnostic[] {
  const xml = raw.length > MAX_XML_BYTES ? raw.slice(0, MAX_XML_BYTES) : raw;
  const diagnostics: Diagnostic[] = [];
  const blockRe = /<BugInstance\b([^>]*)>([\s\S]*?)<\/BugInstance>/g;
  let block: RegExpExecArray | null;
  while ((block = blockRe.exec(xml)) !== null) {
    if (diagnostics.length >= MAX_DIAGNOSTICS) break;
    const location = primarySourceLocation(block[2]);
    if (!location) continue;
    diagnostics.push(spotbugsDiagnostic(block[1], block[2], location, diagnostics.length));
  }
  return diagnostics;
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function succeededWithFindings(diagnostics: Diagnostic[]): RunnerResult {
  return {
    status: "succeeded",
    diagnostics,
    semantic: diagnostics.length > 0 ? "warning" : "none",
  };
}

const spotbugsRunner: RunnerDefinition = {
  id: "spotbugs",
  appliesTo: ["java", "kotlin"],
  priority: PRIORITY.DEEP_LANGUAGE_ANALYSIS,
  enabledByDefault: false,

  async run(ctx: DispatchContext): Promise<RunnerResult> {
    const cwd = ctx.cwd || process.cwd();

    const classesDir = await findCompiledClassesDirAsync(cwd);
    if (!classesDir) {
      ctx.log?.(
        "spotbugs: Java project detected but no compiled .class files found — run `mvn compile` / `gradle build` first",
      );
      return { status: "skipped", diagnostics: [], semantic: "none" };
    }

    if (!(await java.isAvailableAsync(cwd))) {
      return { status: "skipped", diagnostics: [], semantic: "none" };
    }

    const signature = await classesSignature(classesDir);
    const cached = scanCache.get(classesDir);
    if (cached?.signature === signature) return succeededWithFindings(cached.diagnostics);

    const cmd = await resolveAvailableOrInstall(spotbugs, "spotbugs", cwd);
    if (!cmd) return { status: "skipped", diagnostics: [], semantic: "none" };

    const tmpXml = path.join(os.tmpdir(), `choco-pi-lsp-spotbugs-${process.pid}-${Date.now()}.xml`);
    const result = await safeSpawnAsync(
      cmd,
      ["-textui", "-xml:withMessages", "-low", "-longBugCodes", "-output", tmpXml, classesDir],
      { cwd, timeout: 120000 },
    );

    let xml = "";
    try {
      xml = await fs.promises.readFile(tmpXml, "utf8");
    } catch {
      if (result.error || (result.status ?? 0) > 1) {
        return {
          status: "failed",
          diagnostics: [],
          semantic: "none",
          rawOutput: (result.stderr || "").slice(0, 500),
        };
      }
      return { status: "succeeded", diagnostics: [], semantic: "none" };
    } finally {
      try {
        await fs.promises.rm(tmpXml, { force: true });
      } catch {}
    }

    const diagnostics = parseSpotbugsXml(xml);
    scanCache.set(classesDir, { signature, diagnostics });
    return succeededWithFindings(diagnostics);
  },
};

export default spotbugsRunner;
