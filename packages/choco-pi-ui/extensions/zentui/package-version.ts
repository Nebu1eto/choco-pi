import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { type BoundaryValue, isBoundaryRecord, isString } from "./runtime-values.ts";

export type PackageVersionResult = {
  ecosystem: string;
  version: string;
};

export type PackageVersionReadResult =
  | { kind: "ok"; result: PackageVersionResult | null }
  | { kind: "error" };

type ManifestSource = {
  files: readonly string[];
  parse: (raw: string) => string | undefined;
  kind?: "file" | "extensions";
};

export const PACKAGE_VERSION_ECOSYSTEMS = [
  "bun",
  "nodejs",
  "deno",
  "maven",
  "gradle",
  "python",
  "rust",
  "php",
  "crystal",
  "dart",
  "elixir",
  "elm",
  "fortran",
  "gleam",
  "haskell",
  "helm",
  "julia",
  "meson",
  "nim",
  "ruby",
  "vlang",
  "xmake",
] as const;

const CONTROL_CHARACTERS = new RegExp(String.raw`[\u0000-\u001f\u007f-\u009f]`);

function unquote(text: string): string {
  if (text.length < 2) return text;
  const first = text[0];
  const last = text.at(-1);
  const quoted = (first === '"' && last === '"') || (first === "'" && last === "'");
  return quoted ? text.slice(1, -1) : text;
}

function stripVersionPrefix(text: string): string {
  let stripped = text;
  while (/^[vV][0-9]/.test(stripped)) stripped = stripped.slice(1);
  return stripped;
}

function cleanVersion(value: string | undefined): string | undefined {
  if (!value || CONTROL_CHARACTERS.test(value)) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const text = stripVersionPrefix(unquote(trimmed)).trim();
  if (!text || /\s/.test(text) || /[{}\\<>]/.test(text)) return undefined;
  return text;
}

function safeJsonParse(raw: string): BoundaryValue {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed;
  } catch {
    return undefined;
  }
}

function lineCommentEnd(raw: string, start: number): number {
  const newline = raw.indexOf("\n", start);
  return newline === -1 ? raw.length : newline;
}

function blockCommentEnd(raw: string, start: number): number {
  const close = raw.indexOf("*/", start);
  return close === -1 ? raw.length : close + 2;
}

function quotedStringEnd(raw: string, openIndex: number): number {
  const quote = raw[openIndex];
  for (let index = openIndex + 1; index < raw.length; index += 1) {
    if (raw[index] === "\\") {
      index += 1;
      continue;
    }
    if (raw[index] === quote) return index;
  }
  return raw.length - 1;
}

function stripJsonComments(raw: string): string {
  let result = "";
  let index = 0;
  while (index < raw.length) {
    const ch = raw[index];
    const next = raw[index + 1];
    if (ch === "/" && next === "/") {
      const end = lineCommentEnd(raw, index + 2);
      if (end < raw.length) result += "\n";
      index = end + 1;
    } else if (ch === "/" && next === "*") {
      index = blockCommentEnd(raw, index + 2);
    } else if (ch === '"' || ch === "'") {
      const end = quotedStringEnd(raw, index);
      result += raw.slice(index, end + 1);
      index = end + 1;
    } else {
      result += ch;
      index += 1;
    }
  }
  return result;
}

function safeJsoncParse(raw: string): BoundaryValue {
  try {
    const parsed: unknown = JSON.parse(stripJsonComments(raw));
    return parsed;
  } catch {
    return undefined;
  }
}

function readJsonVersionField(raw: string, key: string): string | undefined {
  const parsed = safeJsonParse(raw);
  if (!isBoundaryRecord(parsed)) return undefined;
  const value = parsed[key];
  return isString(value) ? value : undefined;
}

function readJsoncVersionField(raw: string, key: string): string | undefined {
  const parsed = safeJsoncParse(raw);
  if (!isBoundaryRecord(parsed)) return undefined;
  const value = parsed[key];
  return isString(value) ? value : undefined;
}

function readTomlSectionKeyValue(raw: string, section: string, key: string): string | undefined {
  const lines = raw.split(/\r?\n/);
  let inTargetSection = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const headerMatch = /^\[\[?([^\]]+)\]?\]\s*$/.exec(trimmed);
    if (headerMatch) {
      const name = (headerMatch[1] ?? "").trim();
      inTargetSection = name === section;
      continue;
    }

    if (!inTargetSection) continue;

    const match = /^([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(trimmed);
    if (!match) continue;
    const candidateKey = match[1] ?? "";
    if (candidateKey !== key) continue;

    let value = (match[2] ?? "").trim();
    const trailingComment = value.indexOf("#");
    if (trailingComment >= 0 && !isInsideString(value, trailingComment)) {
      value = value.slice(0, trailingComment).trim();
    }
    return value || undefined;
  }

  return undefined;
}

function readTopLevelTomlValue(raw: string, key: string): string | undefined {
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (trimmed.startsWith("[")) return undefined;
    const match = /^([A-Za-z0-9_-]+)\s*=\s*(.*?)\s*$/.exec(trimmed);
    if (!match) continue;
    const candidateKey = match[1] ?? "";
    if (candidateKey !== key) continue;
    return trimQuotes((match[2] ?? "").trim());
  }
  return undefined;
}

function trimQuotes(value: string): string {
  if (value.length < 2) return value;
  const first = value[0];
  const last = value[value.length - 1];
  if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
    return value.slice(1, -1);
  }
  return value;
}

function isInsideString(value: string, index: number): boolean {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < index; i++) {
    const ch = value[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (!inDouble && ch === "'") inSingle = !inSingle;
    else if (!inSingle && ch === '"') inDouble = !inDouble;
  }
  return inSingle || inDouble;
}

function readYamlTopLevelValue(raw: string, key: string): string | undefined {
  const lines = raw.split(/\r?\n/);
  const target = `${key}:`;
  for (const line of lines) {
    if (line.startsWith(" ") || line.startsWith("\t")) continue;
    if (!line.startsWith(target)) continue;
    const value = line.slice(target.length).trim();
    return value || undefined;
  }
  return undefined;
}

const CABAL_INDENTED_VERSION = /^\s*version\s*:\s*(.+?)\s*$/i;
const CABAL_TOP_LEVEL_VERSION = /^version\s*:\s*(.+?)\s*$/i;

function isCabalFiller(trimmed: string): boolean {
  return trimmed === "" || trimmed.startsWith("--");
}

function findIndentedCabalVersion(lines: readonly string[]): RegExpExecArray | null {
  for (const line of lines) {
    if (isCabalFiller(line.trim())) continue;
    if (!/^\s/.test(line)) return null;
    const match = CABAL_INDENTED_VERSION.exec(line);
    if (match) return match;
  }
  return null;
}

function findTopLevelCabalVersion(lines: readonly string[]): RegExpExecArray | null {
  for (const line of lines) {
    const trimmed = line.trim();
    if (isCabalFiller(trimmed)) continue;
    if (!/^[a-zA-Z][\w-]*\s*:/.test(trimmed)) return null;
    const match = CABAL_TOP_LEVEL_VERSION.exec(trimmed);
    if (match) return match;
  }
  return null;
}

function extractCabalPackageVersion(raw: string): string | undefined {
  const lines = raw.split(/\r?\n/);
  const packageLines = lines.slice(
    lines.findIndex((line) => /^package\s*$/i.test(line.trim())) + 1,
  );
  const match = findIndentedCabalVersion(packageLines) ?? findTopLevelCabalVersion(packageLines);
  return match ? cleanVersion(match[1]) : undefined;
}

const parsers: readonly ManifestSource[] = [
  {
    files: ["package.json"],
    parse: (raw) => cleanVersion(readJsonVersionField(raw, "version")),
  },
  {
    files: ["deno.json", "deno.jsonc"],
    parse: (raw) => cleanVersion(readJsoncVersionField(raw, "version")),
  },
  {
    files: ["pom.xml"],
    parse: (raw) => {
      const match = /<project\b[^>]*>[\s\S]*?<version>\s*([^<]+?)\s*<\/version>/i.exec(raw);
      return cleanVersion(match?.[1]);
    },
  },
  {
    files: ["gradle.properties"],
    parse: (raw) => {
      for (const line of raw.split(/\r?\n/)) {
        const match = /^\s*version\s*[:=]\s*(.+?)\s*$/i.exec(line);
        if (match) return cleanVersion(match[1]);
      }
      return undefined;
    },
  },
  {
    files: ["pyproject.toml"],
    parse: (raw) => {
      const project = cleanVersion(readTomlSectionKeyValue(raw, "project", "version"));
      if (project) return project;
      return cleanVersion(readTomlSectionKeyValue(raw, "tool.poetry", "version"));
    },
  },
  {
    files: ["setup.cfg"],
    parse: (raw) => cleanVersion(readTomlSectionKeyValue(raw, "metadata", "version")),
  },
  {
    files: ["Cargo.toml"],
    parse: (raw) => {
      const direct = readTomlSectionKeyValue(raw, "package", "version");
      const directClean = cleanVersion(direct);
      if (directClean && !/^\s*version\s*\.\s*workspace\s*=\s*true/i.test(direct ?? "")) {
        return directClean;
      }

      if (!/\bversion\s*\.\s*workspace\s*=\s*true/i.test(raw)) return undefined;
      const workspaceMatch = /\[workspace\][\s\S]*?version\s*=\s*["']([^"']+)["']/i.exec(raw);
      return cleanVersion(workspaceMatch?.[1]);
    },
  },
  {
    files: ["composer.json"],
    parse: (raw) => cleanVersion(readJsonVersionField(raw, "version")),
  },
  {
    files: ["shard.yml"],
    parse: (raw) => cleanVersion(readYamlTopLevelValue(raw, "version")),
  },
  {
    files: ["pubspec.yaml", "pubspec.yml"],
    parse: (raw) => cleanVersion(readYamlTopLevelValue(raw, "version")),
  },
  {
    files: ["mix.exs"],
    parse: (raw) => {
      const match = /(?:^|\n)\s*version\s*:\s*["']([^"']+)["']/.exec(raw);
      return cleanVersion(match?.[1]);
    },
  },
  {
    files: ["elm.json"],
    parse: (raw) => cleanVersion(readJsonVersionField(raw, "version")),
  },
  {
    files: ["fpm.toml"],
    parse: (raw) => {
      const fromPackage = cleanVersion(readTomlSectionKeyValue(raw, "package", "version"));
      if (fromPackage) return fromPackage;
      return cleanVersion(readTomlSectionKeyValue(raw, "project", "version"));
    },
  },
  {
    files: ["gleam.toml"],
    parse: (raw) => cleanVersion(readTopLevelTomlValue(raw, "version")),
  },
  {
    files: [".cabal"],
    kind: "extensions",
    parse: (raw) => extractCabalPackageVersion(raw),
  },
  {
    files: ["Chart.yaml"],
    parse: (raw) => cleanVersion(readYamlTopLevelValue(raw, "version")),
  },
  {
    files: ["Project.toml"],
    parse: (raw) => cleanVersion(readTopLevelTomlValue(raw, "version")),
  },
  {
    files: ["meson.build"],
    parse: (raw) => {
      const match = /\bproject\s*\([^)]*?\bversion\s*:\s*['"]([^'"]+)['"]/.exec(raw);
      return cleanVersion(match?.[1]);
    },
  },
  {
    files: [".nimble"],
    kind: "extensions",
    parse: (raw) => cleanVersion(readTopLevelTomlValue(raw, "version")),
  },
  {
    files: [".gemspec"],
    kind: "extensions",
    parse: (raw) => {
      const quoted = /\b(?:spec\.|\.)?version\s*=\s*["']([^"']+)["']/.exec(raw);
      if (quoted) return cleanVersion(quoted[1]);
      return undefined;
    },
  },
  {
    files: ["v.mod"],
    parse: (raw) => {
      const match = /\bversion\s*:\s*['"]([^'']+)['"]/.exec(raw);
      if (match) return cleanVersion(match[1]);
      const numeric = /\bversion\s*:\s*([0-9][^\s,]+)/.exec(raw);
      return cleanVersion(numeric?.[1]);
    },
  },
  {
    files: ["xmake.lua"],
    parse: (raw) => {
      const match = /^\s*set_version\s*\(\s*["']([^"']+)["']\s*\)/m.exec(raw);
      return cleanVersion(match?.[1]);
    },
  },
];

const ECOSYSTEM_BY_FILE = new Map([
  ["package.json", "nodejs"],
  ["pom.xml", "maven"],
  ["gradle.properties", "gradle"],
  ["deno.json", "deno"],
  ["deno.jsonc", "deno"],
  ["pyproject.toml", "python"],
  ["setup.cfg", "python"],
  ["cargo.toml", "rust"],
  ["composer.json", "php"],
  ["shard.yml", "crystal"],
  ["pubspec.yaml", "dart"],
  ["pubspec.yml", "dart"],
  ["mix.exs", "elixir"],
  ["elm.json", "elm"],
  ["fpm.toml", "fortran"],
  ["gleam.toml", "gleam"],
  ["chart.yaml", "helm"],
  ["project.toml", "julia"],
  ["meson.build", "meson"],
  ["v.mod", "vlang"],
  ["xmake.lua", "xmake"],
]);

const ECOSYSTEM_BY_SUFFIX = [
  [".cabal", "haskell"],
  [".nimble", "nim"],
  [".gemspec", "ruby"],
] as const;

function ecosystemFor(file: string): string {
  const lower = file.toLowerCase();
  const bySuffix = ECOSYSTEM_BY_SUFFIX.find(([suffix]) => lower.endsWith(suffix));
  return ECOSYSTEM_BY_FILE.get(lower) ?? bySuffix?.[1] ?? "unknown";
}

async function safeReadFile(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
}

function hasAnyExtension(name: string, extensions: readonly string[]): boolean {
  const lower = name.toLowerCase();
  for (const ext of extensions) {
    if (lower.endsWith(ext)) return true;
  }
  return false;
}

async function manifestVersion(source: ManifestSource, path: string): Promise<string | undefined> {
  const raw = await safeReadFile(path);
  if (raw === undefined) return undefined;
  try {
    return source.parse(raw);
  } catch {
    return undefined;
  }
}

async function readNamedManifestVersion(cwd: string): Promise<PackageVersionResult | undefined> {
  for (const source of parsers) {
    if (source.kind === "extensions") continue;
    for (const file of source.files) {
      const version = await manifestVersion(source, join(cwd, file));
      if (version) return { ecosystem: ecosystemFor(file), version };
    }
  }
  return undefined;
}

async function listDirectory(cwd: string): Promise<readonly string[] | undefined> {
  try {
    return await readdir(cwd);
  } catch {
    return undefined;
  }
}

async function readExtensionManifestVersion(
  cwd: string,
  entries: readonly string[],
): Promise<PackageVersionResult | null> {
  for (const source of parsers) {
    if (source.kind !== "extensions") continue;
    for (const entry of entries) {
      const version = hasAnyExtension(entry, source.files)
        ? await manifestVersion(source, join(cwd, entry))
        : undefined;
      if (version) return { ecosystem: ecosystemFor(entry), version };
    }
  }
  return null;
}

export async function readPackageVersion(cwd: string): Promise<PackageVersionResult | null> {
  const named = await readNamedManifestVersion(cwd);
  if (named) return named;
  const entries = await listDirectory(cwd);
  return entries ? readExtensionManifestVersion(cwd, entries) : null;
}

export async function readPackageVersionResult(cwd: string): Promise<PackageVersionReadResult> {
  try {
    return { kind: "ok", result: await readPackageVersion(cwd) };
  } catch {
    return { kind: "error" };
  }
}

export const __test__ = {
  parsers,
  cleanVersion,
  ecosystemFor,
  hasAnyExtension,
};
