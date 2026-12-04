import { basename, dirname, win32 } from "node:path";
import { isGeneratedOrArtifact } from "./generated-artifacts.ts";
import { isWindowsPath } from "./path-utils.ts";

export type FileRole =
  | "source"
  | "test"
  | "init"
  | "re-export"
  | "generated"
  | "config"
  | "stub"
  | "migration";

const RE_EXPORT_LINE = /^export\s+(type\s+)?\*\s+from\s+|^export\s*\{[^}]*\}\s+from\s+/;

function isReExportBarrel(content: string): boolean {
  const lines = content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("//") && !l.startsWith("*") && !l.startsWith("/*"));
  return lines.length > 0 && lines.every((l) => RE_EXPORT_LINE.test(l));
}

function isTypeStub(content: string): boolean {
  const lines = content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(
      (l) =>
        l &&
        !l.startsWith("//") &&
        !l.startsWith("*") &&
        !l.startsWith("/*") &&
        l !== "{" &&
        l !== "}",
    );
  if (lines.length < 4) return false;
  const typeOnlyLines = lines.filter(
    (l) =>
      /^(export\s+)?(interface|type|abstract\s+class|declare\s+(class|function|const|var|let|module|namespace|enum))\s+/.test(
        l,
      ) ||
      /^(import\s+type\s+|import\s+\{)/.test(l) ||
      /^export\s+type\s+\{/.test(l),
  );
  return typeOnlyLines.length / lines.length >= 0.75;
}

const TEST_BASENAME_MARKERS = [".test.", ".spec."];
const TEST_BASENAME_PREFIXES = ["test_", "spec_"];
const TEST_DIR_SEGMENTS = ["/__tests__/", "/test/", "/tests/", "/spec/", "/specs/"];
const CONFIG_SUFFIXES = [".config.ts", ".config.js", ".config.mjs", ".config.cjs"];
const INDEX_BASENAMES = new Set([
  "index.ts",
  "index.tsx",
  "index.js",
  "index.mjs",
  "index.cjs",
  "index.jsx",
  "__init__.py",
  "mod.rs",
]);

function isTestPath(base: string, dir: string): boolean {
  return (
    TEST_BASENAME_MARKERS.some((marker) => base.includes(marker)) ||
    TEST_BASENAME_PREFIXES.some((prefix) => base.startsWith(prefix)) ||
    TEST_DIR_SEGMENTS.some((segment) => dir.includes(segment)) ||
    /[/_-]tests?\/?$/.test(dir) ||
    /[/_-]specs?\/?$/.test(dir)
  );
}

function isMigrationPath(dir: string, base: string): boolean {
  return (
    dir.includes("/migrations/") ||
    dir.includes("/migration/") ||
    /\/\d{4,}_[a-z]/.test(dir + "/" + base)
  );
}

interface RolePathParts {
  readonly base: string;
  readonly dir: string;
}

function roleBaseAndDir(filePath: string): RolePathParts {
  const usesWindowsPathSyntax = isWindowsPath(filePath);
  const base = (
    usesWindowsPathSyntax ? win32.basename(filePath) : basename(filePath)
  ).toLowerCase();
  const dir = (usesWindowsPathSyntax ? win32.dirname(filePath) : dirname(filePath))
    .replace(/\\/g, "/")
    .toLowerCase();
  return { base, dir };
}

export function detectFileRole(filePath: string, content?: string): FileRole {
  const { base, dir } = roleBaseAndDir(filePath);
  if (isTestPath(base, dir)) return "test";
  if (isGeneratedOrArtifact(filePath, { content, includeDeclarations: false })) {
    return "generated";
  }
  if (isMigrationPath(dir, base)) return "migration";
  if (CONFIG_SUFFIXES.some((suffix) => base.endsWith(suffix))) return "config";
  if (base.endsWith(".d.ts")) return "stub";
  if (content && isTypeStub(content)) return "stub";
  if (!INDEX_BASENAMES.has(base)) return "source";
  return content && isReExportBarrel(content) ? "re-export" : "init";
}
