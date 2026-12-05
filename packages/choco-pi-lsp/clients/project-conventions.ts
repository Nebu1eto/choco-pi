import * as fs from "node:fs";
import { readFile, stat } from "node:fs/promises";
import * as path from "node:path";
import { FS_FAN_OUT_LIMIT, filterBounded } from "./bounded-map.ts";
import {
  manifestDependencyValue,
  parsePackageManifest,
  type PackageManifest,
} from "./package-manifest.ts";
import { pathExists } from "./path-exists.ts";

export type FrameworkConfidence = "high" | "medium" | "low";

export interface FrameworkDetection {
  id: string;
  confidence: FrameworkConfidence;
  signals: string[];
}

export interface AgentDocSummary {
  filePath: string;
  lineCount: number;
}

export interface ProjectConventions {
  frameworks: FrameworkDetection[];
  testRunners: string[];
  buildTools: string[];
  agentDocs: AgentDocSummary[];
}

interface ConventionFacts {
  pkg: PackageManifest | undefined;
  files: ReadonlySet<string>;
  dirs: ReadonlySet<string>;
}

const NEXT_CONFIG_FILES = ["next.config.js", "next.config.mjs", "next.config.ts"] as const;
const VITE_CONFIG_FILES = [
  "vite.config.ts",
  "vite.config.js",
  "vite.config.mjs",
  "vite.config.mts",
] as const;
const VITEST_CONFIG_FILES = [
  "vitest.config.ts",
  "vitest.config.js",
  "vitest.config.mjs",
  "vitest.config.mts",
] as const;
const PROBED_FILES: readonly string[] = [
  ...NEXT_CONFIG_FILES,
  ...VITE_CONFIG_FILES,
  ...VITEST_CONFIG_FILES,
];
const PROBED_DIRS: readonly string[] = ["src/pages", "pages", "src/app", "app"];
const AGENT_DOC_CANDIDATES = ["AGENTS.md", "CLAUDE.md", ".cursorrules"] as const;

function emptyConventions(): ProjectConventions {
  return { frameworks: [], testRunners: [], buildTools: [], agentDocs: [] };
}

function probePath(cwd: string, relativePath: string): string {
  return path.join(cwd, ...relativePath.split("/"));
}

function parseManifestText(text: string): PackageManifest | undefined {
  try {
    return parsePackageManifest(text);
  } catch {
    return undefined;
  }
}

function readPackageJson(cwd: string): PackageManifest | undefined {
  try {
    return parseManifestText(fs.readFileSync(path.join(cwd, "package.json"), "utf-8"));
  } catch {
    return undefined;
  }
}

async function readPackageJsonAsync(cwd: string): Promise<PackageManifest | undefined> {
  try {
    return parseManifestText(await readFile(path.join(cwd, "package.json"), "utf-8"));
  } catch {
    return undefined;
  }
}

function hasDep(pkg: PackageManifest | undefined, name: string): boolean {
  if (!pkg) return false;
  return Boolean(
    manifestDependencyValue(pkg, name, ["dependencies", "devDependencies", "peerDependencies"]),
  );
}

function fileExists(target: string): boolean {
  try {
    return fs.existsSync(target);
  } catch {
    return false;
  }
}

function dirExists(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

async function dirExistsAsync(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory();
  } catch {
    return false;
  }
}

function loadConventionFacts(cwd: string): ConventionFacts {
  return {
    pkg: readPackageJson(cwd),
    files: new Set(PROBED_FILES.filter((file) => fileExists(probePath(cwd, file)))),
    dirs: new Set(PROBED_DIRS.filter((dir) => dirExists(probePath(cwd, dir)))),
  };
}

async function loadConventionFactsAsync(cwd: string): Promise<ConventionFacts> {
  const pkg = await readPackageJsonAsync(cwd);
  const files = await filterBounded(PROBED_FILES, FS_FAN_OUT_LIMIT, (file) =>
    pathExists(probePath(cwd, file)),
  );
  const dirs = await filterBounded(PROBED_DIRS, FS_FAN_OUT_LIMIT, (dir) =>
    dirExistsAsync(probePath(cwd, dir)),
  );
  return { pkg, files: new Set(files), dirs: new Set(dirs) };
}

function detectReact(facts: ConventionFacts): FrameworkDetection | undefined {
  const { pkg } = facts;
  const signals: string[] = [];
  if (hasDep(pkg, "react")) signals.push("package.json:dependencies.react");
  if (hasDep(pkg, "react-dom")) signals.push("package.json:dependencies.react-dom");
  if (hasDep(pkg, "@types/react")) signals.push("package.json:devDependencies.@types/react");
  if (signals.length === 0) return undefined;
  const confidence: FrameworkConfidence = hasDep(pkg, "react-dom") ? "high" : "medium";
  return { id: "react", confidence, signals };
}

function existingFiles(facts: ConventionFacts, candidates: readonly string[]): string[] {
  return candidates.filter((candidate) => facts.files.has(candidate));
}

function detectNext(facts: ConventionFacts): FrameworkDetection | undefined {
  const { pkg, dirs } = facts;
  const signals: string[] = [];
  if (hasDep(pkg, "next")) signals.push("package.json:dependencies.next");
  signals.push(...existingFiles(facts, NEXT_CONFIG_FILES));
  if (dirs.has("src/pages")) signals.push("src/pages/");
  else if (dirs.has("pages")) signals.push("pages/");
  if (dirs.has("src/app")) signals.push("src/app/");
  else if (dirs.has("app")) signals.push("app/");
  if (signals.length === 0) return undefined;
  return { id: "next", confidence: nextConfidence(hasDep(pkg, "next"), signals), signals };
}

function nextConfidence(hasNextDep: boolean, signals: readonly string[]): FrameworkConfidence {
  if (!hasNextDep) return "low";
  return signals.some((s) => s.startsWith("next.config.")) ? "high" : "medium";
}

function detectVite(facts: ConventionFacts): FrameworkDetection | undefined {
  const { pkg } = facts;
  const signals: string[] = [];
  if (hasDep(pkg, "vite")) signals.push("package.json:devDependencies.vite");
  signals.push(...existingFiles(facts, VITE_CONFIG_FILES));
  if (signals.length === 0) return undefined;
  const confidence: FrameworkConfidence =
    hasDep(pkg, "vite") && signals.some((s) => s.startsWith("vite.config.")) ? "high" : "medium";
  return { id: "vite", confidence, signals };
}

function detectVitest(facts: ConventionFacts): FrameworkDetection | undefined {
  const { pkg } = facts;
  const signals: string[] = [];
  if (hasDep(pkg, "vitest")) signals.push("package.json:devDependencies.vitest");
  signals.push(...existingFiles(facts, VITEST_CONFIG_FILES));
  if (signals.length === 0) return undefined;
  const confidence: FrameworkConfidence = hasDep(pkg, "vitest") ? "high" : "medium";
  return { id: "vitest", confidence, signals };
}

function lineCountOf(raw: string): number {
  return raw.split(/\r?\n/).length;
}

function summarizeAgentDocs(cwd: string): AgentDocSummary[] {
  const docs: AgentDocSummary[] = [];
  for (const candidate of AGENT_DOC_CANDIDATES) {
    try {
      const raw = fs.readFileSync(path.join(cwd, candidate), "utf-8");
      docs.push({ filePath: candidate, lineCount: lineCountOf(raw) });
    } catch {}
  }
  return docs;
}

async function summarizeAgentDocsAsync(cwd: string): Promise<AgentDocSummary[]> {
  const docs: AgentDocSummary[] = [];
  for (const candidate of AGENT_DOC_CANDIDATES) {
    try {
      const raw = await readFile(path.join(cwd, candidate), "utf-8");
      docs.push({ filePath: candidate, lineCount: lineCountOf(raw) });
    } catch {}
  }
  return docs;
}

function composeConventions(
  facts: ConventionFacts,
  agentDocs: AgentDocSummary[],
): ProjectConventions {
  const frameworks: FrameworkDetection[] = [];
  for (const detector of [detectReact, detectNext, detectVite, detectVitest]) {
    const detection = detector(facts);
    if (detection) frameworks.push(detection);
  }

  const testRunners: string[] = [];
  if (frameworks.some((f) => f.id === "vitest")) testRunners.push("vitest");

  const buildTools: string[] = [];
  if (frameworks.some((f) => f.id === "vite")) buildTools.push("vite");
  if (frameworks.some((f) => f.id === "next")) buildTools.push("next");

  return { frameworks, testRunners, buildTools, agentDocs };
}

export function detectProjectConventions(cwd: string): ProjectConventions {
  if (!dirExists(cwd)) return emptyConventions();
  return composeConventions(loadConventionFacts(cwd), summarizeAgentDocs(cwd));
}

export async function detectProjectConventionsAsync(cwd: string): Promise<ProjectConventions> {
  if (!(await dirExistsAsync(cwd))) return emptyConventions();
  const facts = await loadConventionFactsAsync(cwd);
  return composeConventions(facts, await summarizeAgentDocsAsync(cwd));
}
