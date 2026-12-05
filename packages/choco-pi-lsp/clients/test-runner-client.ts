import { arr, compile, nullable, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import {
  finite,
  isFiniteNumber,
  isObjectRecord,
  isString,
  type LspBoundaryValue,
} from "./runtime-guards.ts";
import { createSubsystemLogger } from "./extension-log.ts";
import * as fs from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import * as path from "node:path";
import { minimatch } from "./deps/minimatch.ts";
import { findFirstExistingPath } from "./dispatch/path-probes.ts";
import { detectFileRole } from "./file-role.ts";
import { findGlobalBinary } from "./package-manager.ts";
import { pathExists } from "./path-exists.ts";
import { isMeasuredDuration, toMeasuredDurationMs } from "./run-duration.ts";
import { safeSpawn, safeSpawnAsync } from "./safe-spawn.ts";

const optionalFinite = opt(nullable(finite()));
const optionalString = opt(nullable(str()));

const isJsonTestReport = compile(
  obj(
    {
      numPassedTests: optionalFinite,
      numFailedTests: optionalFinite,
      numSkippedTests: optionalFinite,
      numPendingTests: optionalFinite,
      numTodoTests: optionalFinite,
      testResults: opt(nullable(arr(unknown()))),
    },
    { open: true },
  ),
).check;

const isJsonTestSuite = compile(
  obj(
    {
      status: optionalString,
      message: optionalString,
      startTime: optionalFinite,
      endTime: optionalFinite,
      assertionResults: opt(nullable(arr(unknown()))),
    },
    { open: true },
  ),
).check;

const isJsonAssertion = compile(
  obj(
    {
      status: optionalString,
      title: optionalString,
      duration: optionalFinite,
      failureMessages: opt(nullable(arr(str()))),
      location: opt(unknown()),
    },
    { open: true },
  ),
).check;

const isJsonAssertionLocation = compile(obj({ line: finite() }, { open: true })).check;

interface JsonAssertion {
  readonly status?: string;
  readonly title: string;
  readonly duration?: number;
  readonly failureMessages: readonly string[];
  readonly line?: number;
}

interface JsonSuite {
  readonly status?: string;
  readonly message?: string;
  readonly startTime?: number;
  readonly endTime?: number;
  readonly assertions: readonly JsonAssertion[];
}

function decodeJsonAssertion(value: LspBoundaryValue): JsonAssertion[] {
  if (!isJsonAssertion(value)) return [];
  return [
    {
      status: value.status ?? undefined,
      title: value.title ?? "",
      duration: value.duration ?? undefined,
      failureMessages: value.failureMessages ?? [],
      line: isJsonAssertionLocation(value.location) ? value.location.line : undefined,
    },
  ];
}

function decodeJsonSuite(value: LspBoundaryValue): JsonSuite[] {
  if (!isJsonTestSuite(value)) return [];
  return [
    {
      status: value.status ?? undefined,
      message: value.message ?? undefined,
      startTime: value.startTime ?? undefined,
      endTime: value.endTime ?? undefined,
      assertions: (value.assertionResults ?? []).flatMap(decodeJsonAssertion),
    },
  ];
}

function unparsedJsonReportError(run: RunnerOutput, runner: string): string | undefined {
  if (run.exitCode !== 0) {
    return `Tests failed (could not parse output; ${runner} exited with ${run.exitCode})`;
  }
  if (run.stdout.includes("FAIL") || run.stderr.includes("FAIL")) {
    return "Tests failed (could not parse output)";
  }
  return undefined;
}

function hasTruthyDependency(
  manifest: LspBoundaryValue,
  sections: readonly string[],
  name: string,
): boolean {
  if (!isObjectRecord(manifest)) return false;
  let value: LspBoundaryValue;
  for (const section of sections) {
    const dependencies = manifest[section];
    if (isObjectRecord(dependencies) && Object.hasOwn(dependencies, name)) {
      value = dependencies[name];
    }
  }
  return Boolean(value);
}

export interface TestResult {
  file: string;
  sourceFile: string;
  runner: string;
  passed: number;
  failed: number;
  skipped: number;
  failures: TestFailure[];
  duration?: number;
  error?: string;
}

export interface TestFailure {
  name: string;
  message: string;
  location?: string;
  stack?: string;
}

export interface RunnerConfig {
  configFiles: string[];
  command: string;
  binName?: string;
  args: (testFile: string, cwd: string) => string[];
  parseJson: boolean;
}

const SOURCE_TO_TEST_PATTERNS: Array<{
  ext: string;
  testExts: string[];
  dirs: string[];
}> = [
  {
    ext: ".ts",
    testExts: [".test.ts", ".spec.ts"],
    dirs: ["__tests__", "tests", ".", "__tests__"],
  },
  {
    ext: ".tsx",
    testExts: [".test.tsx", ".spec.tsx"],
    dirs: ["__tests__", "tests", ".", "__tests__"],
  },
  {
    ext: ".js",
    testExts: [".test.js", ".spec.js"],
    dirs: ["__tests__", "tests", ".", "__tests__"],
  },
  {
    ext: ".jsx",
    testExts: [".test.jsx", ".spec.jsx"],
    dirs: ["__tests__", "tests", ".", "__tests__"],
  },
  {
    ext: ".py",
    testExts: ["test_*.py", "*_test.py"],
    dirs: ["tests", "test", ".", "."],
  },
  { ext: ".go", testExts: ["_test.go"], dirs: [".", ".", ".", "."] },
  { ext: ".rs", testExts: [".rs"], dirs: ["tests", "tests", "src", "."] },
  { ext: ".php", testExts: ["Test.php"], dirs: ["tests"] },
  { ext: ".ex", testExts: ["_test.exs"], dirs: ["test"] },
];

const MAX_NODE_MODULES_WALK_UP = 5;

const MAX_PYTEST_RECURSE_DEPTH = 3;

interface RUNNERSValues extends Record<string, RunnerConfig> {}
export const RUNNERS: RUNNERSValues = {
  vitest: {
    configFiles: ["vitest.config.ts", "vitest.config.js", "vitest.config.mjs"],
    command: "npx",
    binName: "vitest",
    args: (testFile, _cwd) => ["vitest", "run", testFile, "--reporter=json", "--passWithNoTests"],
    parseJson: true,
  },
  jest: {
    configFiles: ["jest.config.ts", "jest.config.js", "jest.config.json", ".jestrc.js"],
    command: "npx",
    binName: "jest",
    args: (testFile, _cwd) => ["jest", testFile, "--json", "--passWithNoTests", "--forceExit"],
    parseJson: true,
  },
  pytest: {
    configFiles: ["pytest.ini", "pyproject.toml", "setup.cfg", "tox.ini"],
    command: "python",
    args: (testFile, _cwd) => ["-m", "pytest", testFile, "--tb=short", "-q"],
    parseJson: false,
  },
  go: {
    configFiles: ["go.mod"],
    command: "go",
    args: (testFile, cwd) => {
      const relPath = path.relative(cwd, testFile);
      const pkgDir = path.dirname(relPath);
      return ["test", `-run`, ".", `./${pkgDir === "." ? "." : pkgDir}`];
    },
    parseJson: false,
  },
  cargo: {
    configFiles: ["Cargo.toml"],
    command: "cargo",
    args: (_testFile, _cwd) => ["test", "--no-fail-fast"],
    parseJson: false,
  },
  dotnet: {
    configFiles: ["*.csproj", "*.sln"],
    command: "dotnet",
    args: (_testFile, _cwd) => ["test", "--no-build"],
    parseJson: false,
  },
  gradle: {
    configFiles: ["build.gradle", "build.gradle.kts", "settings.gradle"],
    command: process.platform === "win32" ? "gradlew.bat" : "./gradlew",
    args: (_testFile, _cwd) => ["test", "--no-daemon"],
    parseJson: false,
  },
  maven: {
    configFiles: ["pom.xml"],
    command: "mvn",
    args: (_testFile, _cwd) => ["test", "-q"],
    parseJson: false,
  },
  rspec: {
    configFiles: [".rspec", "spec/spec_helper.rb"],
    command: "bundle",
    binName: "bundle",
    args: (testFile, _cwd) => ["exec", "rspec", testFile],
    parseJson: false,
  },
  minitest: {
    configFiles: ["Gemfile"],
    command: "ruby",
    args: (testFile, _cwd) => ["-Itest", testFile],
    parseJson: false,
  },
  phpunit: {
    configFiles: ["phpunit.xml", "phpunit.xml.dist", "composer.json"],
    command: "phpunit",
    args: (testFile, _cwd) => [testFile],
    parseJson: false,
  },
  mix: {
    configFiles: ["mix.exs"],
    command: "mix",
    args: (testFile, _cwd) => ["test", testFile],
    parseJson: false,
  },
};

export function stripWrapperArgs(binName: string, args: string[]): string[] {
  if (args[0] === binName) return args.slice(1);
  if (args[0] === "-m" && args[1] === binName) return args.slice(2);
  return args;
}

export interface DetectedTestRunner {
  runner: string;
  config: RunnerConfig;
}

interface TestCounts {
  passed: number;
  failed: number;
  skipped: number;
}

interface GenericRunnerCounts extends TestCounts {
  matched: boolean;
}

const PACKAGE_JSON_DEPENDENCY_SECTIONS = ["dependencies", "devDependencies"];

const PACKAGE_JSON_RUNNERS: ReadonlyArray<{
  runner: string;
  dependencies: readonly string[];
  message: string;
}> = [
  { runner: "vitest", dependencies: ["vitest"], message: "Detected vitest in package.json" },
  { runner: "jest", dependencies: ["jest"], message: "Detected jest in package.json" },
  {
    runner: "pytest",
    dependencies: ["pytest", "pytest-cov"],
    message: "Detected pytest in package.json (unusual)",
  },
];

const HOISTED_NODE_RUNNERS = ["vitest", "jest"];

const BUILD_TOOL_RUNNERS = ["go", "cargo", "dotnet", "gradle", "maven"];

function readJsonFile(filePath: string): LspBoundaryValue {
  try {
    const parsed: LspBoundaryValue = JSON.parse(fs.readFileSync(filePath, "utf-8"));
    return parsed;
  } catch {
    return undefined;
  }
}

function pyprojectConfiguresPytest(pyprojectPath: string): boolean {
  if (!fs.existsSync(pyprojectPath)) return false;
  try {
    return fs.readFileSync(pyprojectPath, "utf-8").includes("[tool.pytest.ini_options]");
  } catch {
    return false;
  }
}

function composerRequiresPhpunit(composerPath: string): boolean {
  if (!fs.existsSync(composerPath)) return false;
  return hasTruthyDependency(
    readJsonFile(composerPath),
    ["require", "require-dev"],
    "phpunit/phpunit",
  );
}

function runnerConfigFilePresent(runner: string, cwd: string, configFile: string): boolean {
  const configPath = path.join(cwd, configFile);
  if (runner === "pytest" && configFile === "pyproject.toml") {
    return pyprojectConfiguresPytest(configPath);
  }
  if (runner === "phpunit" && configFile === "composer.json") {
    return composerRequiresPhpunit(configPath);
  }
  return fs.existsSync(configPath);
}

function readDirNames(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function buildConfigPresent(cwd: string, configFile: string): boolean {
  if (!configFile.includes("*")) return fs.existsSync(path.join(cwd, configFile));
  const configPattern = new RegExp(configFile.replace(/\*/g, ".*"));
  return readDirNames(cwd).some((name) => configPattern.test(name));
}

async function readJsonFileAsync(filePath: string): Promise<LspBoundaryValue> {
  try {
    const parsed: LspBoundaryValue = JSON.parse(await readFile(filePath, "utf-8"));
    return parsed;
  } catch {
    return undefined;
  }
}

async function pyprojectConfiguresPytestAsync(pyprojectPath: string): Promise<boolean> {
  try {
    return (await readFile(pyprojectPath, "utf-8")).includes("[tool.pytest.ini_options]");
  } catch {
    return false;
  }
}

async function composerRequiresPhpunitAsync(composerPath: string): Promise<boolean> {
  if (!(await pathExists(composerPath))) return false;
  return hasTruthyDependency(
    await readJsonFileAsync(composerPath),
    ["require", "require-dev"],
    "phpunit/phpunit",
  );
}

function runnerConfigFilePresentAsync(
  runner: string,
  cwd: string,
  configFile: string,
): Promise<boolean> {
  const configPath = path.join(cwd, configFile);
  if (runner === "pytest" && configFile === "pyproject.toml") {
    return pyprojectConfiguresPytestAsync(configPath);
  }
  if (runner === "phpunit" && configFile === "composer.json") {
    return composerRequiresPhpunitAsync(configPath);
  }
  return pathExists(configPath);
}

async function readDirNamesAsync(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

async function buildConfigPresentAsync(cwd: string, configFile: string): Promise<boolean> {
  if (!configFile.includes("*")) return pathExists(path.join(cwd, configFile));
  const configPattern = new RegExp(configFile.replace(/\*/g, ".*"));
  return (await readDirNamesAsync(cwd)).some((name) => configPattern.test(name));
}

async function someAsync<T>(
  items: readonly T[],
  predicate: (item: T) => Promise<boolean>,
): Promise<boolean> {
  for (const item of items) {
    if (await predicate(item)) return true;
  }
  return false;
}

function importsSourceBasename(content: string, basename: string): boolean {
  return (
    content.includes(`/${basename}"`) ||
    content.includes(`/${basename}'`) ||
    content.includes(`/${basename}.`) ||
    content.includes(`"${basename}"`) ||
    content.includes(`'${basename}'`)
  );
}

const IMPORT_SCAN_TEST_PATTERN = /\.(test|spec)\.(ts|tsx|js|jsx|mjs)$/;

function importScanDirs(sourceFilePath: string, cwd: string): string[] {
  return [path.join(cwd, "tests"), path.join(cwd, "__tests__"), path.dirname(sourceFilePath)];
}

type TestRunTargetStrategy = "failed-first" | "related" | "self";

export interface TestRunTarget {
  testFile: string;
  runner: string;
  config: RunnerConfig;
  strategy: TestRunTargetStrategy;
}

interface TestRunTargetInputs {
  readonly sourceFilePath: string;
  readonly detected: DetectedTestRunner;
  readonly failedSet: ReadonlySet<string> | undefined;
  readonly selfIsTest: boolean;
  readonly related: { testFile: string; runner: string } | null;
}

function failedFirstTestFile(inputs: TestRunTargetInputs, failedSet: ReadonlySet<string>): string {
  const { related, selfIsTest, sourceFilePath } = inputs;
  if (related) {
    const relatedAbs = path.resolve(related.testFile);
    if (failedSet.has(relatedAbs)) return relatedAbs;
  }
  if (selfIsTest) {
    const selfAbs = path.resolve(sourceFilePath);
    if (failedSet.has(selfAbs)) return selfAbs;
  }
  return [...failedSet][0];
}

function selectTestRunTarget(inputs: TestRunTargetInputs): TestRunTarget | null {
  const { detected, failedSet, selfIsTest, related, sourceFilePath } = inputs;
  const target = (testFile: string, strategy: TestRunTargetStrategy): TestRunTarget => ({
    testFile,
    runner: detected.runner,
    config: detected.config,
    strategy,
  });
  if (failedSet && failedSet.size > 0) {
    return target(failedFirstTestFile(inputs, failedSet), "failed-first");
  }
  if (selfIsTest) return target(path.resolve(sourceFilePath), "self");
  if (!related) return null;
  return target(path.resolve(related.testFile), "related");
}

function isPytestCandidate(fileName: string, pattern: string, basename: string): boolean {
  if (fileName === pattern) return true;
  return fileName.startsWith("test_") && fileName.endsWith(".py") && fileName.includes(basename);
}

function isSkippedPytestDir(dirName: string): boolean {
  return dirName === "__pycache__" || dirName.startsWith(".");
}

interface TestFileSearch {
  readonly sourceDir: string;
  readonly cwd: string;
  readonly basename: string;
  readonly relDir: string | null;
}

interface RunnerOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly testFile: string;
  readonly cwd: string;
}

function wildcardTestSearchDirs(search: TestFileSearch, testDir: string): string[] {
  if (testDir === ".") return [search.sourceDir];
  if (search.relDir) {
    return [path.join(search.cwd, testDir, search.relDir), path.join(search.cwd, testDir)];
  }
  return [path.join(search.cwd, testDir)];
}

function jsonSuiteSpanMs(suites: readonly JsonSuite[]): number {
  let minStart = Number.POSITIVE_INFINITY;
  let maxEnd = Number.NEGATIVE_INFINITY;
  for (const suite of suites) {
    if (!isFiniteNumber(suite.startTime) || !isFiniteNumber(suite.endTime)) continue;
    minStart = Math.min(minStart, suite.startTime);
    maxEnd = Math.max(maxEnd, suite.endTime);
  }
  return maxEnd - minStart;
}

function jsonAssertionTotalMs(suites: readonly JsonSuite[]): number {
  let total = 0;
  for (const suite of suites) {
    for (const assertion of suite.assertions) {
      if (isFiniteNumber(assertion.duration) && assertion.duration > 0) total += assertion.duration;
    }
  }
  return total;
}

function matchedInt(pattern: RegExp, text: string): number {
  const match = pattern.exec(text);
  return match ? Number.parseInt(match[1], 10) : 0;
}

function phpunitCounts(output: string): TestCounts {
  const okMatch = /OK\s*\((\d+)\s+tests?,\s*\d+\s+assertions?\)/i.exec(output);
  if (okMatch) return { passed: Number.parseInt(okMatch[1], 10), failed: 0, skipped: 0 };
  const total = matchedInt(/Tests:\s*(\d+)/i, output);
  const failed = matchedInt(/Failures:\s*(\d+)/i, output) + matchedInt(/Errors:\s*(\d+)/i, output);
  const skipped = matchedInt(/Skipped:\s*(\d+)/i, output);
  return { passed: Math.max(0, total - failed - skipped), failed, skipped };
}

function phpunitClockDurationMs(clockMatch: RegExpExecArray): number {
  const hours = clockMatch[1] ? Number.parseInt(clockMatch[1], 10) : 0;
  const minutes = Number.parseInt(clockMatch[2], 10);
  const seconds = Number.parseInt(clockMatch[3], 10);
  const millis = clockMatch[4] ? Number.parseInt(clockMatch[4].padEnd(3, "0"), 10) : 0;
  return ((hours * 60 + minutes) * 60 + seconds) * 1000 + millis;
}

function phpunitUnitScale(unit: string): number {
  if (unit.startsWith("ms") || unit.startsWith("milli")) return 1;
  return unit.startsWith("min") ? 60_000 : 1000;
}

function phpunitDurationMs(output: string): number | undefined {
  const clockMatch = /^Time:\s*(?:(\d+):)?(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?/im.exec(output);
  if (clockMatch) return phpunitClockDurationMs(clockMatch);
  const legacyMatch = /^Time:\s*([\d.]+)\s*(seconds?|s|ms|milliseconds?|minutes?)\b/im.exec(output);
  if (!legacyMatch) return undefined;
  const value = Number.parseFloat(legacyMatch[1]);
  if (!Number.isFinite(value) || value <= 0) return undefined;
  return Math.round(value * phpunitUnitScale(legacyMatch[2].toLowerCase()));
}

function cargoSummaryCounts(output: string): Partial<TestCounts> | undefined {
  const summary =
    /test result:\s+\w+\.\s+(\d+)\s+passed;\s+(\d+)\s+failed;\s+(\d+)\s+ignored;/i.exec(output);
  if (!summary) return undefined;
  return {
    passed: Number.parseInt(summary[1], 10),
    failed: Number.parseInt(summary[2], 10),
    skipped: Number.parseInt(summary[3], 10),
  };
}

function dotnetSummaryCounts(output: string): Partial<TestCounts> | undefined {
  const summary = /Failed:\s*(\d+),\s*Passed:\s*(\d+),\s*Skipped:\s*(\d+)/i.exec(output);
  if (!summary) return undefined;
  return {
    failed: Number.parseInt(summary[1], 10),
    passed: Number.parseInt(summary[2], 10),
    skipped: Number.parseInt(summary[3], 10),
  };
}

function mavenSummaryCounts(output: string): Partial<TestCounts> | undefined {
  const lines = [
    ...output.matchAll(
      /^.*?Tests run:\s*(\d+),\s*Failures:\s*(\d+),\s*Errors:\s*(\d+),\s*Skipped:\s*(\d+).*$/gim,
    ),
  ];
  const aggregates = lines.filter((line) => !/Time elapsed:/i.test(line[0]));
  const scored = aggregates.length > 0 ? aggregates : lines;
  if (scored.length === 0) return undefined;
  let total = 0;
  let failed = 0;
  let skipped = 0;
  for (const line of scored) {
    total += Number.parseInt(line[1], 10);
    failed += Number.parseInt(line[2], 10) + Number.parseInt(line[3], 10);
    skipped += Number.parseInt(line[4], 10);
  }
  return { failed, skipped, passed: Math.max(0, total - failed - skipped) };
}

function totalAndFailedCounts(
  summary: RegExpExecArray | null,
  failedOf: (summary: RegExpExecArray) => number,
): Partial<TestCounts> | undefined {
  if (!summary) return undefined;
  const total = Number.parseInt(summary[1], 10);
  const failed = failedOf(summary);
  return { failed, passed: Math.max(0, total - failed) };
}

function secondGroupInt(summary: RegExpExecArray): number {
  return Number.parseInt(summary[2], 10);
}

function rspecSummaryCounts(output: string): Partial<TestCounts> | undefined {
  return totalAndFailedCounts(
    /(\d+)\s+examples?,\s+(\d+)\s+failures?/i.exec(output),
    secondGroupInt,
  );
}

function minitestSummaryCounts(output: string): Partial<TestCounts> | undefined {
  return totalAndFailedCounts(
    /(\d+)\s+runs?,\s+\d+\s+assertions?,\s+(\d+)\s+failures?,\s+(\d+)\s+errors?/i.exec(output),
    (summary) => Number.parseInt(summary[2], 10) + Number.parseInt(summary[3], 10),
  );
}

function gradleSummaryCounts(output: string): Partial<TestCounts> | undefined {
  return totalAndFailedCounts(
    /(\d+)\s+tests? completed,\s+(\d+)\s+failed/i.exec(output),
    secondGroupInt,
  );
}

const GENERIC_SUMMARY_PARSERS = [
  cargoSummaryCounts,
  dotnetSummaryCounts,
  mavenSummaryCounts,
  rspecSummaryCounts,
  minitestSummaryCounts,
  gradleSummaryCounts,
];

function genericSummaryCounts(output: string): GenericRunnerCounts {
  const counts: GenericRunnerCounts = { passed: 0, failed: 0, skipped: 0, matched: false };
  for (const parseSummary of GENERIC_SUMMARY_PARSERS) {
    const summary = parseSummary(output);
    if (summary) Object.assign(counts, summary, { matched: true });
  }
  return counts;
}

function countTopLevelGoFailures(goFailNames: readonly string[]): number {
  const failNameSet = new Set(goFailNames);
  return goFailNames.filter((name) => {
    const slash = name.indexOf("/");
    return slash === -1 || !failNameSet.has(name.slice(0, slash));
  }).length;
}

function applyGoPackageCounts(
  counts: GenericRunnerCounts,
  output: string,
  goFailNames: readonly string[],
): void {
  const failedPackage = /^FAIL(?![^\n]*\[(?:build|setup) failed\])[^\S\n]+\S+/m.test(output);
  const okPackageCount = [...output.matchAll(/^ok[^\S\n]+\S+[^\S\n]+[\d.]+s/gm)].length;
  if (goFailNames.length > 0 || failedPackage) {
    counts.failed = Math.max(counts.failed, countTopLevelGoFailures(goFailNames) || 1);
    counts.matched = true;
  }
  if (okPackageCount > 0) {
    counts.passed = Math.max(counts.passed, okPackageCount);
    counts.matched = true;
  }
}

function genericFailureEntries(output: string, goFailNames: readonly string[]): TestFailure[] {
  const otherNames = [
    ...output.matchAll(/^[^\S\n]*FAILED[^\S\n]+(\S.*)$/gm),
    ...output.matchAll(/^[^\S\n]*Failure:[^\S\n]+(\S.*)$/gm),
  ].map((match) => match[1].trim());
  return [...goFailNames, ...otherNames].slice(0, 5).map((name) => ({ name, message: name }));
}

function settleGenericCounts(
  counts: GenericRunnerCounts,
  exitCode: number,
  runnerError: string | undefined,
): void {
  if (exitCode !== 0 && counts.failed === 0 && !runnerError) counts.failed = 1;
  if (counts.passed === 0 && counts.failed === 0 && counts.skipped === 0 && exitCode === 0) {
    counts.passed = 1;
  }
}

function genericFallbackFailureMessage(output: string, runner: string): string {
  const firstFailureLine =
    output
      .split("\n")
      .find((line) => /fail|error|exception/i.test(line))
      ?.trim()
      .slice(0, 300) ?? "";
  return firstFailureLine || `Tests failed for runner ${runner}`;
}

export class TestRunnerClient {
  private readonly log: (msg: string) => void;
  private readonly availableRunners: Map<string, boolean> = new Map();
  private readonly failedTestsByRunner: Map<string, Set<string>> = new Map();
  private readonly vitestTestGlobsCache: Map<
    string,
    { include?: string[]; exclude?: string[] } | null
  > = new Map();

  constructor(verbose = false) {
    this.log = verbose ? createSubsystemLogger("test-runner") : () => {};
  }

  detectRunner(cwd: string, sourceFilePath?: string): DetectedTestRunner | null {
    return (
      this.detectRunnerFromConfigFiles(cwd) ??
      this.detectRunnerFromPackageJson(cwd) ??
      this.detectHoistedNodeRunner(cwd) ??
      this.detectBuildToolRunner(cwd) ??
      this.detectGlobalPytest(sourceFilePath)
    );
  }

  async detectRunnerAsync(
    cwd: string,
    sourceFilePath?: string,
  ): Promise<DetectedTestRunner | null> {
    return (
      (await this.detectRunnerFromConfigFilesAsync(cwd)) ??
      this.runnerFromPackageJson(cwd, await readJsonFileAsync(path.join(cwd, "package.json"))) ??
      (await this.detectHoistedNodeRunnerAsync(cwd)) ??
      (await this.detectBuildToolRunnerAsync(cwd)) ??
      (await this.detectGlobalPytestAsync(sourceFilePath))
    );
  }

  private detectRunnerFromConfigFiles(cwd: string): DetectedTestRunner | null {
    for (const [name, config] of Object.entries(RUNNERS)) {
      const cacheKey = `${cwd}:${name}:config`;
      const cached = this.availableRunners.get(cacheKey);
      if (cached === true) return { runner: name, config };
      if (cached === false) continue;

      const found = config.configFiles.some((configFile) =>
        runnerConfigFilePresent(name, cwd, configFile),
      );
      this.availableRunners.set(cacheKey, found);
      if (found) {
        this.log(`Detected runner via config: ${name}`);
        return { runner: name, config };
      }
    }
    return null;
  }

  private async detectRunnerFromConfigFilesAsync(cwd: string): Promise<DetectedTestRunner | null> {
    for (const [name, config] of Object.entries(RUNNERS)) {
      const cacheKey = `${cwd}:${name}:config`;
      const cached = this.availableRunners.get(cacheKey);
      if (cached === true) return { runner: name, config };
      if (cached === false) continue;

      const found = await someAsync(config.configFiles, (configFile) =>
        runnerConfigFilePresentAsync(name, cwd, configFile),
      );
      this.availableRunners.set(cacheKey, found);
      if (found) {
        this.log(`Detected runner via config: ${name}`);
        return { runner: name, config };
      }
    }
    return null;
  }

  private detectRunnerFromPackageJson(cwd: string): DetectedTestRunner | null {
    return this.runnerFromPackageJson(cwd, readJsonFile(path.join(cwd, "package.json")));
  }

  private runnerFromPackageJson(cwd: string, pkg: LspBoundaryValue): DetectedTestRunner | null {
    for (const candidate of PACKAGE_JSON_RUNNERS) {
      const declared = candidate.dependencies.some((dependency) =>
        hasTruthyDependency(pkg, PACKAGE_JSON_DEPENDENCY_SECTIONS, dependency),
      );
      if (!declared) continue;
      this.log(candidate.message);
      this.availableRunners.set(`${cwd}:${candidate.runner}:config`, true);
      return { runner: candidate.runner, config: RUNNERS[candidate.runner] };
    }
    return null;
  }

  private detectHoistedNodeRunner(cwd: string): DetectedTestRunner | null {
    for (const runner of HOISTED_NODE_RUNNERS) {
      const hoisted = this.findHoistedNodeModulesPackage(cwd, runner);
      if (hoisted) {
        this.log(`Detected ${runner} in node_modules (${hoisted})`);
        return { runner, config: RUNNERS[runner] };
      }
    }
    return null;
  }

  private async detectHoistedNodeRunnerAsync(cwd: string): Promise<DetectedTestRunner | null> {
    for (const runner of HOISTED_NODE_RUNNERS) {
      const hoisted = await this.findHoistedNodeModulesPackageAsync(cwd, runner);
      if (hoisted) {
        this.log(`Detected ${runner} in node_modules (${hoisted})`);
        return { runner, config: RUNNERS[runner] };
      }
    }
    return null;
  }

  private detectBuildToolRunner(cwd: string): DetectedTestRunner | null {
    for (const name of BUILD_TOOL_RUNNERS) {
      const config = RUNNERS[name];
      if (config.configFiles.some((configFile) => buildConfigPresent(cwd, configFile))) {
        this.log(`Detected ${name} from config file`);
        return { runner: name, config };
      }
    }
    return null;
  }

  private async detectBuildToolRunnerAsync(cwd: string): Promise<DetectedTestRunner | null> {
    for (const name of BUILD_TOOL_RUNNERS) {
      const config = RUNNERS[name];
      if (
        await someAsync(config.configFiles, (configFile) =>
          buildConfigPresentAsync(cwd, configFile),
        )
      ) {
        this.log(`Detected ${name} from config file`);
        return { runner: name, config };
      }
    }
    return null;
  }

  private detectGlobalPytest(sourceFilePath: string | undefined): DetectedTestRunner | null {
    const isPythonSource = isString(sourceFilePath) && sourceFilePath.endsWith(".py");
    if (!isPythonSource) return null;
    try {
      const whichCmd = process.platform === "win32" ? "where" : "which";
      const result = safeSpawn(whichCmd, ["pytest"], { timeout: 2000 });
      if (result.status !== 0) return null;
      this.log("Detected pytest globally");
      return { runner: "pytest", config: RUNNERS.pytest };
    } catch {
      return null;
    }
  }

  private async detectGlobalPytestAsync(
    sourceFilePath: string | undefined,
  ): Promise<DetectedTestRunner | null> {
    const isPythonSource = isString(sourceFilePath) && sourceFilePath.endsWith(".py");
    if (!isPythonSource) return null;
    try {
      const whichCmd = process.platform === "win32" ? "where" : "which";
      const result = await safeSpawnAsync(whichCmd, ["pytest"], { timeout: 2000 });
      if (result.status !== 0) return null;
      this.log("Detected pytest globally");
      return { runner: "pytest", config: RUNNERS.pytest };
    } catch {
      return null;
    }
  }

  private findHoistedNodeModulesPackage(cwd: string, packageName: string): string | null {
    let dir = path.resolve(cwd);
    for (let level = 0; level <= MAX_NODE_MODULES_WALK_UP; level++) {
      const nodeModulesPath = path.join(dir, "node_modules");
      if (fs.existsSync(path.join(nodeModulesPath, packageName))) {
        return nodeModulesPath;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return null;
  }

  private async findHoistedNodeModulesPackageAsync(
    cwd: string,
    packageName: string,
  ): Promise<string | null> {
    let dir = path.resolve(cwd);
    for (let level = 0; level <= MAX_NODE_MODULES_WALK_UP; level++) {
      const nodeModulesPath = path.join(dir, "node_modules");
      if (await pathExists(path.join(nodeModulesPath, packageName))) {
        return nodeModulesPath;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return null;
  }

  private findPytestMatchRecursive(
    rootDir: string,
    pattern: string,
    basename: string,
    maxDepth: number,
  ): string | null {
    const queue: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];

    while (queue.length > 0) {
      const next = queue.shift();
      if (!next) break;
      const { dir, depth } = next;

      let entries: import("node:fs").Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isFile() && isPytestCandidate(entry.name, pattern, basename)) return fullPath;
        if (entry.isDirectory() && depth < maxDepth && !isSkippedPytestDir(entry.name)) {
          queue.push({ dir: fullPath, depth: depth + 1 });
        }
      }
    }

    return null;
  }

  private async findPytestMatchRecursiveAsync(
    rootDir: string,
    pattern: string,
    basename: string,
    maxDepth: number,
  ): Promise<string | null> {
    const queue: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];

    while (queue.length > 0) {
      const next = queue.shift();
      if (!next) break;
      const { dir, depth } = next;

      let entries: import("node:fs").Dirent[];
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isFile() && isPytestCandidate(entry.name, pattern, basename)) return fullPath;
        if (entry.isDirectory() && depth < maxDepth && !isSkippedPytestDir(entry.name)) {
          queue.push({ dir: fullPath, depth: depth + 1 });
        }
      }
    }

    return null;
  }

  private relativeSourceDir(sourceFilePath: string, cwd: string): string | null {
    const dir = path.dirname(sourceFilePath);
    const relDir = path.relative(cwd, path.resolve(cwd, dir));
    if (!relDir || relDir === "." || relDir.startsWith("..") || path.isAbsolute(relDir)) {
      return null;
    }
    return relDir;
  }

  parseVitestTestGlobs(cwd: string): { include?: string[]; exclude?: string[] } | null {
    if (this.vitestTestGlobsCache.has(cwd)) {
      return this.vitestTestGlobsCache.get(cwd) ?? null;
    }

    const candidates = [...RUNNERS.vitest.configFiles, "vitest.config.mts"];

    let content: string | null = null;
    for (const cf of candidates) {
      try {
        content = fs.readFileSync(path.join(cwd, cf), "utf-8");
        break;
      } catch {
        continue;
      }
    }

    return this.cacheVitestTestGlobs(cwd, content);
  }

  private async parseVitestTestGlobsAsync(
    cwd: string,
  ): Promise<{ include?: string[]; exclude?: string[] } | null> {
    if (this.vitestTestGlobsCache.has(cwd)) {
      return this.vitestTestGlobsCache.get(cwd) ?? null;
    }

    const candidates = [...RUNNERS.vitest.configFiles, "vitest.config.mts"];

    let content: string | null = null;
    for (const cf of candidates) {
      try {
        content = await readFile(path.join(cwd, cf), "utf-8");
        break;
      } catch {
        continue;
      }
    }

    return this.cacheVitestTestGlobs(cwd, content);
  }

  private cacheVitestTestGlobs(
    cwd: string,
    content: string | null,
  ): { include?: string[]; exclude?: string[] } | null {
    let result: { include?: string[]; exclude?: string[] } | null = null;
    if (content !== null) {
      const include = this.extractGlobArrayLiteral(content, "include");
      const exclude = this.extractGlobArrayLiteral(content, "exclude");
      if (include || exclude) {
        result = {};
        if (include) result.include = include;
        if (exclude) result.exclude = exclude;
      }
    }

    this.vitestTestGlobsCache.set(cwd, result);
    return result;
  }

  private extractGlobArrayLiteral(content: string, key: string): string[] | undefined {
    const arrayMatch = new RegExp(`\\b${key}\\s*:\\s*\\[([^\\]]*)\\]`).exec(content);
    if (!arrayMatch) return undefined;

    const body = arrayMatch[1];
    const literalPattern = /'([^'\\]*)'|"([^"\\]*)"|`([^`\\]*)`/g;
    const literals: string[] = [];
    let lastEnd = 0;
    let match: RegExpExecArray | null;
    while ((match = literalPattern.exec(body)) !== null) {
      const between = body.slice(lastEnd, match.index).trim();
      if (between !== "" && !/^,$/.test(between)) return undefined;
      literals.push(match[1] ?? match[2] ?? match[3] ?? "");
      lastEnd = literalPattern.lastIndex;
    }
    const trailing = body.slice(lastEnd).trim();
    if (trailing !== "" && trailing !== ",") return undefined;

    return literals.length > 0 ? literals : undefined;
  }

  private isTestFile(sourceFilePath: string, cwd: string, runner: string): boolean {
    const globs = runner === "vitest" ? this.parseVitestTestGlobs(cwd) : null;
    return this.isTestFileWithGlobs(sourceFilePath, cwd, globs);
  }

  private async isTestFileAsync(
    sourceFilePath: string,
    cwd: string,
    runner: string,
  ): Promise<boolean> {
    const globs = runner === "vitest" ? await this.parseVitestTestGlobsAsync(cwd) : null;
    return this.isTestFileWithGlobs(sourceFilePath, cwd, globs);
  }

  private isTestFileWithGlobs(
    sourceFilePath: string,
    cwd: string,
    globs: { include?: string[]; exclude?: string[] } | null,
  ): boolean {
    const result = detectFileRole(sourceFilePath) === "test";
    if (!globs) return result;
    const rel = path.relative(cwd, path.resolve(cwd, sourceFilePath)).replace(/\\/g, "/");
    const matches = (globs_: string[] | undefined, filter?: (g: string) => boolean) =>
      !!globs_?.some((g) => (!filter || filter(g)) && minimatch(rel, g, { dot: true }));

    if (matches(globs.exclude)) return false;
    if (!result && matches(globs.include, (g) => this.isNarrowTestGlob(g))) return true;
    return result;
  }

  private isNarrowTestGlob(glob: string): boolean {
    const testDirPattern = /^(tests?|specs?|__tests__)$/i;
    for (const segment of glob.split("/")) {
      if (segment.includes("*") || segment.includes("?")) break;
      if (testDirPattern.test(segment)) return true;
    }

    const lastWildcard = Math.max(glob.lastIndexOf("*"), glob.lastIndexOf("?"));
    const suffix = lastWildcard >= 0 ? glob.slice(lastWildcard + 1) : glob;
    const dotSegments = suffix.split(".").filter(Boolean);
    return dotSegments.length >= 2;
  }

  findTestFile(
    sourceFilePath: string,
    cwd: string,
    runnerOverride?: string,
  ): { testFile: string; runner: string } | null {
    const ext = path.extname(sourceFilePath);
    const patterns = SOURCE_TO_TEST_PATTERNS.find((p) => p.ext === ext);
    if (!patterns) return null;

    const detected = runnerOverride
      ? { runner: runnerOverride, config: RUNNERS[runnerOverride] }
      : this.detectRunner(cwd, sourceFilePath);
    if (!detected) return null;

    const search: TestFileSearch = {
      sourceDir: path.dirname(sourceFilePath),
      cwd,
      basename: path.basename(sourceFilePath, ext),
      relDir: this.relativeSourceDir(sourceFilePath, cwd),
    };
    for (let i = 0; i < patterns.testExts.length; i++) {
      const testFile = this.findTestFileForPattern(search, patterns.testExts[i], patterns.dirs[i]);
      if (testFile) return { testFile, runner: detected.runner };
    }

    const importMatch = this.findTestFileByImport(sourceFilePath, cwd);
    return importMatch ? { testFile: importMatch, runner: detected.runner } : null;
  }

  async findTestFileAsync(
    sourceFilePath: string,
    cwd: string,
    runnerOverride?: string,
  ): Promise<{ testFile: string; runner: string } | null> {
    const ext = path.extname(sourceFilePath);
    const patterns = SOURCE_TO_TEST_PATTERNS.find((p) => p.ext === ext);
    if (!patterns) return null;

    const detected = runnerOverride
      ? { runner: runnerOverride, config: RUNNERS[runnerOverride] }
      : await this.detectRunnerAsync(cwd, sourceFilePath);
    if (!detected) return null;

    const search: TestFileSearch = {
      sourceDir: path.dirname(sourceFilePath),
      cwd,
      basename: path.basename(sourceFilePath, ext),
      relDir: this.relativeSourceDir(sourceFilePath, cwd),
    };
    for (let i = 0; i < patterns.testExts.length; i++) {
      const testFile = await this.findTestFileForPatternAsync(
        search,
        patterns.testExts[i],
        patterns.dirs[i],
      );
      if (testFile) return { testFile, runner: detected.runner };
    }

    const importMatch = await this.findTestFileByImportAsync(sourceFilePath, cwd);
    return importMatch ? { testFile: importMatch, runner: detected.runner } : null;
  }

  private findTestFileForPattern(
    search: TestFileSearch,
    testExt: string,
    testDir: string,
  ): string | null {
    if (testExt.includes("*")) {
      return this.findWildcardTestFile(search, testExt.replace(/\*/g, search.basename), testDir);
    }
    return this.findNamedTestFile(search, search.basename + testExt, testDir);
  }

  private findTestFileForPatternAsync(
    search: TestFileSearch,
    testExt: string,
    testDir: string,
  ): Promise<string | null> {
    if (testExt.includes("*")) {
      return this.findWildcardTestFileAsync(
        search,
        testExt.replace(/\*/g, search.basename),
        testDir,
      );
    }
    return this.findNamedTestFileAsync(search, search.basename + testExt, testDir);
  }

  private findWildcardTestFile(
    search: TestFileSearch,
    pattern: string,
    testDir: string,
  ): string | null {
    for (const searchDir of wildcardTestSearchDirs(search, testDir)) {
      const match = readDirNames(searchDir).find((name) =>
        isPytestCandidate(name, pattern, search.basename),
      );
      if (match) {
        const testPath = path.join(searchDir, match);
        this.log(`Found test file: ${testPath}`);
        return testPath;
      }
    }
    if (testDir === ".") return null;

    const recursiveMatch = this.findPytestMatchRecursive(
      path.join(search.cwd, testDir),
      pattern,
      search.basename,
      MAX_PYTEST_RECURSE_DEPTH,
    );
    if (recursiveMatch) this.log(`Found test file (recursive): ${recursiveMatch}`);
    return recursiveMatch;
  }

  private async findWildcardTestFileAsync(
    search: TestFileSearch,
    pattern: string,
    testDir: string,
  ): Promise<string | null> {
    for (const searchDir of wildcardTestSearchDirs(search, testDir)) {
      const match = (await readDirNamesAsync(searchDir)).find((name) =>
        isPytestCandidate(name, pattern, search.basename),
      );
      if (match) {
        const testPath = path.join(searchDir, match);
        this.log(`Found test file: ${testPath}`);
        return testPath;
      }
    }
    if (testDir === ".") return null;

    const recursiveMatch = await this.findPytestMatchRecursiveAsync(
      path.join(search.cwd, testDir),
      pattern,
      search.basename,
      MAX_PYTEST_RECURSE_DEPTH,
    );
    if (recursiveMatch) this.log(`Found test file (recursive): ${recursiveMatch}`);
    return recursiveMatch;
  }

  private findNamedTestFile(
    search: TestFileSearch,
    testFilename: string,
    testDir: string,
  ): string | null {
    const searchPaths = this.namedTestFileCandidates(search, testFilename, testDir);
    const testPath = searchPaths.find((candidate) => fs.existsSync(candidate));
    if (testPath === undefined) return null;
    this.log(`Found test file: ${testPath}`);
    return testPath;
  }

  private async findNamedTestFileAsync(
    search: TestFileSearch,
    testFilename: string,
    testDir: string,
  ): Promise<string | null> {
    const searchPaths = this.namedTestFileCandidates(search, testFilename, testDir);
    const testPath = await findFirstExistingPath(searchPaths);
    if (testPath === undefined) return null;
    this.log(`Found test file: ${testPath}`);
    return testPath;
  }

  private namedTestFileCandidates(
    search: TestFileSearch,
    testFilename: string,
    testDir: string,
  ): string[] {
    const { sourceDir, cwd, relDir } = search;
    return [
      path.join(sourceDir, testFilename),
      path.join(sourceDir, "__tests__", testFilename),
      ...(relDir
        ? [
            path.join(cwd, "tests", relDir, testFilename),
            path.join(cwd, "__tests__", relDir, testFilename),
          ]
        : []),
      path.join(cwd, "tests", testFilename),
      path.join(cwd, "__tests__", testFilename),
      ...this.sourceRootMirroredCandidates(sourceDir, cwd, testDir, testFilename),
    ];
  }

  getTestRunTarget(sourceFilePath: string, cwd: string): TestRunTarget | null {
    const detected = this.detectRunner(cwd, sourceFilePath);
    if (!detected) return null;

    const selfIsTest = this.isTestFile(sourceFilePath, cwd, detected.runner);
    const related = selfIsTest ? null : this.findTestFile(sourceFilePath, cwd, detected.runner);
    const failedSet = this.failedTestsByRunner.get(this.failedKey(cwd, detected.runner));
    return selectTestRunTarget({ sourceFilePath, detected, failedSet, selfIsTest, related });
  }

  async getTestRunTargetAsync(sourceFilePath: string, cwd: string): Promise<TestRunTarget | null> {
    const detected = await this.detectRunnerAsync(cwd, sourceFilePath);
    if (!detected) return null;

    const selfIsTest = await this.isTestFileAsync(sourceFilePath, cwd, detected.runner);
    const related = selfIsTest
      ? null
      : await this.findTestFileAsync(sourceFilePath, cwd, detected.runner);
    const failedSet = this.failedTestsByRunner.get(this.failedKey(cwd, detected.runner));
    return selectTestRunTarget({ sourceFilePath, detected, failedSet, selfIsTest, related });
  }

  async runTestFileAsync(
    testFile: string,
    cwd: string,
    runner: string,
    config: RunnerConfig,
  ): Promise<TestResult> {
    const absoluteTestFile = path.resolve(testFile);
    if (!(await pathExists(absoluteTestFile))) {
      return this.emptyResult(absoluteTestFile, "", runner, "Test file not found");
    }

    try {
      const { command, args } = await this.resolveExec(runner, config, absoluteTestFile, cwd);
      this.log(`Running (async): ${command} ${args.join(" ")}`);

      const result = await safeSpawnAsync(command, args, {
        cwd,
        timeout: 60000,
      });

      const stdout = result.stdout || "";
      const stderr = result.stderr || "";

      if (result.error) {
        this.log(`Runner error: ${result.error.message}`);
        return this.emptyResult(
          absoluteTestFile,
          "",
          runner,
          `Runner error: ${result.error.message}`,
        );
      }

      const parsed = this.parseRunnerOutput(runner, {
        stdout,
        stderr,
        exitCode: result.status ?? 0,
        testFile: absoluteTestFile,
        cwd,
      });
      this.recordResult(cwd, runner, absoluteTestFile, parsed);
      return parsed;
    } catch (err) {
      const message = isObjectRecord(err) && isString(err.message) ? err.message : undefined;
      this.log(`Run error: ${String(message)}`);
      return this.emptyResult(absoluteTestFile, "", runner, message);
    }
  }

  async hasTestFile(sourceFilePath: string, cwd: string): Promise<boolean> {
    return (await this.findTestFileAsync(sourceFilePath, cwd)) !== null;
  }

  private parseRunnerOutput(runner: string, run: RunnerOutput): TestResult {
    const { stdout, stderr, exitCode, testFile, cwd } = run;
    switch (runner) {
      case "vitest":
      case "jest":
        return this.parseJsonTestOutput(run, runner);
      case "pytest":
        return this.parsePytestOutput(stdout, stderr, exitCode, testFile, cwd, runner);
      case "phpunit":
        return this.parsePhpunitOutput(stdout, stderr, exitCode, testFile, runner);
      case "mix":
        return this.parseMixTestOutput(stdout, stderr, exitCode, testFile, runner);
      default:
        return this.parseGenericRunnerOutput(stdout, stderr, exitCode, testFile, runner);
    }
  }

  suggestTestFiles(
    sourceFiles: string[],
    cwd: string,
  ): Array<{ testFile: string; sourceFile: string; runner: string }> {
    const seen = new Set<string>();
    const results: Array<{
      testFile: string;
      sourceFile: string;
      runner: string;
    }> = [];
    for (const sourceFile of sourceFiles) {
      const found = this.findTestFile(sourceFile, cwd);
      if (!found) continue;
      const abs = path.resolve(found.testFile);
      if (seen.has(abs)) continue;
      seen.add(abs);
      results.push({ testFile: abs, sourceFile, runner: found.runner });
    }
    return results;
  }

  async suggestTestFilesAsync(
    sourceFiles: string[],
    cwd: string,
  ): Promise<Array<{ testFile: string; sourceFile: string; runner: string }>> {
    const seen = new Set<string>();
    const results: Array<{
      testFile: string;
      sourceFile: string;
      runner: string;
    }> = [];
    for (const sourceFile of sourceFiles) {
      const found = await this.findTestFileAsync(sourceFile, cwd);
      if (!found) continue;
      const abs = path.resolve(found.testFile);
      if (seen.has(abs)) continue;
      seen.add(abs);
      results.push({ testFile: abs, sourceFile, runner: found.runner });
    }
    return results;
  }

  private parseJsonTestOutput(run: RunnerOutput, runner: string): TestResult {
    const { testFile, cwd, exitCode } = run;
    let json: LspBoundaryValue;
    try {
      json = JSON.parse(run.stdout);
    } catch {
      return this.emptyResult(testFile, "", runner, unparsedJsonReportError(run, runner));
    }
    if (!isJsonTestReport(json)) {
      return this.emptyResult(testFile, "", runner, unparsedJsonReportError(run, runner));
    }

    const suites = (json.testResults ?? []).flatMap(decodeJsonSuite);
    const failed = json.numFailedTests ?? 0;
    return {
      file: testFile,
      sourceFile: "",
      runner,
      passed: json.numPassedTests ?? 0,
      failed,
      skipped: Math.max(
        json.numSkippedTests ?? 0,
        (json.numPendingTests ?? 0) + (json.numTodoTests ?? 0),
      ),
      failures: suites.flatMap((suite) => this.jsonSuiteFailures(suite, testFile, cwd)),
      duration: this.jsonRunDurationMs(suites),
      error:
        exitCode !== 0 && failed === 0 ? `Runner ${runner} exited with ${exitCode}` : undefined,
    };
  }

  private jsonSuiteFailures(suite: JsonSuite, testFile: string, cwd: string): TestFailure[] {
    if (suite.status !== "failed") return [];
    return suite.assertions
      .filter((test) => test.status === "failed")
      .map((test) => ({
        name: test.title,
        message: (test.failureMessages[0] ?? "") || (suite.message ?? "") || "Test failed",
        location:
          test.line === undefined ? undefined : `${path.relative(cwd, testFile)}:${test.line}`,
        stack: this.truncateStack(test.failureMessages.join("\n")),
      }));
  }

  private jsonRunDurationMs(suites: readonly JsonSuite[]): number | undefined {
    const span = jsonSuiteSpanMs(suites);
    if (Number.isFinite(span) && span > 0) return Math.round(span);
    const assertionTotal = jsonAssertionTotalMs(suites);
    if (assertionTotal > 0) return Math.round(assertionTotal);
    if (Number.isFinite(span) && span === 0) return 0;
    return undefined;
  }

  private parsePytestOutput(
    stdout: string,
    stderr: string,
    exitCode: number,
    testFile: string,
    _cwd: string,
    runner: string,
  ): TestResult {
    const failures: TestFailure[] = [];
    const output = `${stdout}\n${stderr}`;

    const summaryMatch =
      /(\d+)\s+passed?.*?(\d+)\s+failed.*?in\s+([\d.]+)s/i.exec(output) ??
      /(\d+)\s+passed.*?in\s+([\d.]+)s/i.exec(output);

    let passed = 0;
    let failed = 0;
    let skipped = 0;
    let duration: number | undefined;

    if (summaryMatch) {
      const passedMatch = /(\d+)\s+passed/.exec(output);
      const failedMatch = /(\d+)\s+failed/.exec(output);
      const skippedMatch = /(\d+)\s+skipped/.exec(output);
      const durationMatch = /in\s+([\d.]+)s/.exec(output);

      passed = passedMatch ? parseInt(passedMatch[1], 10) : 0;
      failed = failedMatch ? parseInt(failedMatch[1], 10) : 0;
      skipped = skippedMatch ? parseInt(skippedMatch[1], 10) : 0;
      if (durationMatch) duration = Math.round(parseFloat(durationMatch[1]) * 1000);
    }

    const failureRegex = /FAILED\s+(\S+::\S+)\s*-\s*(.+?)(?:\n|$)/g;
    let match;
    while ((match = failureRegex.exec(output)) !== null) {
      failures.push({
        name: match[1],
        message: match[2].trim().slice(0, 500),
        location: match[1].replace("::", ":"),
      });
    }

    const tracebackRegex = /_{10,}\s*\n\s*(\w+Error:\s*.+?)(?:\n|$)/gs;
    while ((match = tracebackRegex.exec(output)) !== null) {
      if (failures.length > 0 && !failures[failures.length - 1].stack) {
        failures[failures.length - 1].stack = match[1].trim().slice(0, 1000);
      }
    }

    return {
      file: testFile,
      sourceFile: "",
      runner,
      passed,
      failed,
      skipped,
      failures,
      duration,
      error: exitCode === 2 ? "Pytest configuration error" : undefined,
    };
  }

  private parsePhpunitOutput(
    stdout: string,
    stderr: string,
    exitCode: number,
    testFile: string,
    runner: string,
  ): TestResult {
    const output = `${stdout}\n${stderr}`;
    const { passed, failed, skipped } = phpunitCounts(output);
    const failures: TestFailure[] = [...output.matchAll(/^\d+\)\s+(\S+)/gm)].map((match) => ({
      name: match[1],
      message: match[1],
    }));

    return {
      file: testFile,
      sourceFile: "",
      runner,
      passed,
      failed,
      skipped,
      failures,
      duration: phpunitDurationMs(output),
      error: exitCode !== 0 && passed === 0 && failed === 0 ? "PHPUnit runner error" : undefined,
    };
  }

  private parseMixTestOutput(
    stdout: string,
    stderr: string,
    exitCode: number,
    testFile: string,
    runner: string,
  ): TestResult {
    const output = `${stdout}\n${stderr}`;
    let passed = 0;
    let failed = 0;
    let skipped = 0;
    let duration: number | undefined;

    const summaryMatch =
      /(\d+)\s+tests?,\s*(\d+)\s+failures?(?:,\s*(\d+)\s+excluded)?(?:,\s*(\d+)\s+skipped)?/i.exec(
        output,
      );
    if (summaryMatch) {
      const total = Number.parseInt(summaryMatch[1], 10);
      failed = Number.parseInt(summaryMatch[2], 10);
      const excluded = summaryMatch[3] ? Number.parseInt(summaryMatch[3], 10) : 0;
      const skippedCount = summaryMatch[4] ? Number.parseInt(summaryMatch[4], 10) : 0;
      skipped = excluded + skippedCount;
      passed = Math.max(0, total - failed - skipped);
    }

    const durationMatch = /Finished in\s+([\d.]+)\s+seconds?/i.exec(output);
    if (durationMatch) {
      duration = Math.round(Number.parseFloat(durationMatch[1]) * 1000);
    }

    const failures: TestFailure[] = [];
    const failureRegex = /^\s*\d+\)\s+(.+?)\s*\(([^)]+)\)\s*$/gm;
    let match;
    while ((match = failureRegex.exec(output)) !== null) {
      failures.push({
        name: match[1].trim(),
        message: match[1].trim(),
        location: match[2].trim(),
      });
    }

    return {
      file: testFile,
      sourceFile: "",
      runner,
      passed,
      failed,
      skipped,
      failures,
      duration,
      error: exitCode !== 0 && passed === 0 && failed === 0 ? "mix test runner error" : undefined,
    };
  }

  private parseGenericRunnerDuration(output: string, runner: string): number | undefined {
    switch (runner) {
      case "go":
        return this.parseGoDuration(output);
      case "cargo":
        return this.parseCargoDuration(output);
      case "dotnet":
        return this.parseDotnetDuration(output);
      case "maven":
        return this.parseMavenDuration(output);
      case "rspec":
        return this.parseRspecDuration(output);
      case "minitest":
        return this.parseMinitestDuration(output);
      default:
        return undefined;
    }
  }

  private parseGoDuration(output: string): number | undefined {
    const goSummary = /ok\s+\S+\s+([\d.]+)s/m.exec(output);
    if (!goSummary) return undefined;
    return toMeasuredDurationMs(Number.parseFloat(goSummary[1]) * 1000);
  }

  private parseCargoDuration(output: string): number | undefined {
    const cargoTime = /^test result:.*?;\s*finished in\s+([\d.]+)\s*s\b/im.exec(output);
    if (!cargoTime) return undefined;
    return toMeasuredDurationMs(Number.parseFloat(cargoTime[1]) * 1000);
  }

  private parseDotnetDuration(output: string): number | undefined {
    const dotnetTime =
      /Failed:\s*\d+,\s*Passed:\s*\d+,\s*Skipped:\s*\d+,\s*Total:\s*\d+,\s*Duration:\s*([^\r\n-]+)/i.exec(
        output,
      );
    if (!dotnetTime) return undefined;
    if (/^\s*</.test(dotnetTime[1])) return 0;
    let total = 0;
    let tokens = 0;

    interface UnitsValues extends Record<string, number> {}
    const units: UnitsValues = {
      ms: 1,
      s: 1000,
      m: 60_000,
      h: 3_600_000,
    };
    for (const token of dotnetTime[1].matchAll(/([\d.]+)\s*(ms|h|m|s)\b/gi)) {
      total += Number.parseFloat(token[1]) * units[token[2].toLowerCase()];
      tokens++;
    }
    if (tokens === 0) return undefined;
    return toMeasuredDurationMs(total);
  }

  private parseMavenDuration(output: string): number | undefined {
    let surefireTotal = 0;
    let matched = false;
    for (const line of output.matchAll(
      /^.*Tests run:\s*\d+,.*?Time elapsed:\s*([\d.]+)\s*(?:s|sec|secs|seconds)\b.*$/gim,
    )) {
      const seconds = Number.parseFloat(line[1]);
      if (!Number.isFinite(seconds) || seconds < 0) continue;
      surefireTotal += seconds;
      matched = true;
    }
    if (!matched) return undefined;
    return toMeasuredDurationMs(surefireTotal * 1000);
  }

  private parseRspecDuration(output: string): number | undefined {
    const rspecTime = /^Finished in\s+(?:([\d.]+)\s+minutes?\s+)?([\d.]+)\s+seconds?/im.exec(
      output,
    );
    if (!rspecTime) return undefined;
    const minutes = rspecTime[1] ? Number.parseFloat(rspecTime[1]) : 0;
    return toMeasuredDurationMs(minutes * 60_000 + Number.parseFloat(rspecTime[2]) * 1000);
  }

  private parseMinitestDuration(output: string): number | undefined {
    const minitestTime = /^Finished in\s+([\d.]+)s\s*,/im.exec(output);
    if (!minitestTime) return undefined;
    return toMeasuredDurationMs(Number.parseFloat(minitestTime[1]) * 1000);
  }

  private parseGenericRunnerOutput(
    stdout: string,
    stderr: string,
    exitCode: number,
    testFile: string,
    runner: string,
  ): TestResult {
    const output = `${stdout}\n${stderr}`;
    const duration = this.parseGenericRunnerDuration(output, runner);
    const counts = genericSummaryCounts(output);
    const goFailNames = [...output.matchAll(/--- FAIL:[^\S\n]+([^\s(]+)/g)].map((match) =>
      match[1].trim(),
    );
    if (runner === "go") applyGoPackageCounts(counts, output, goFailNames);

    const runnerError =
      exitCode !== 0 &&
      !counts.matched &&
      goFailNames.length === 0 &&
      output.toLowerCase().includes("error")
        ? `Runner ${runner} exited with ${exitCode}`
        : undefined;
    const failures = runnerError ? [] : genericFailureEntries(output, goFailNames);
    settleGenericCounts(counts, exitCode, runnerError);
    if (failures.length === 0 && counts.failed > 0) {
      failures.push({
        name: `${runner} failure`,
        message: genericFallbackFailureMessage(output, runner),
      });
    }

    this.log(
      runnerError
        ? `Generic runner ${runner}: never started (${runnerError})`
        : `Generic runner ${runner}: ran (matched=${counts.matched}, passed=${counts.passed}, failed=${counts.failed}, failures=${failures.length})`,
    );

    return {
      file: testFile,
      sourceFile: "",
      runner,
      passed: counts.passed,
      failed: counts.failed,
      skipped: counts.skipped,
      failures,
      duration,
      error: runnerError,
    };
  }

  formatResult(result: TestResult): string {
    if (result.error && result.passed === 0 && result.failed === 0) {
      return `[Tests] ⚠ Could not run tests: ${result.error}`;
    }

    const total = result.passed + result.failed + result.skipped;
    if (total === 0) {
      return "";
    }

    const durationStr =
      isMeasuredDuration(result.duration) && result.duration > 0
        ? ` (${(result.duration / 1000).toFixed(2)}s)`
        : "";

    if (result.failed === 0) {
      return `[Tests] ✓ ${result.passed}/${total} passed${durationStr} — ${result.runner}`;
    }

    let output = `[Tests] ✗ ${result.failed}/${total} failed, ${result.passed} passed${durationStr} — ${result.runner}\n`;

    for (const failure of result.failures.slice(0, 5)) {
      output += `  ✗ ${failure.name}\n`;
      const msg = failure.message.split("\n")[0].slice(0, 200);
      output += `    ${msg}\n`;
      if (failure.location) {
        output += `    at ${failure.location}\n`;
      }
    }

    if (result.failures.length > 5) {
      output += `  ... and ${result.failures.length - 5} more failure(s)\n`;
    }

    output += `  → Fix failing tests before proceeding\n`;

    return output.trimEnd();
  }

  private sourceRootMirroredCandidates(
    dir: string,
    cwd: string,
    testDir: string,
    testFilename: string,
  ): string[] {
    const knownSourceRoots = new Set(["src", "lib", "app"]);
    const relDir = path.relative(cwd, dir);
    const segments = relDir.split(path.sep).filter(Boolean);
    if (segments.length > 1 && knownSourceRoots.has(segments[0])) {
      return [path.join(cwd, testDir, ...segments.slice(1), testFilename)];
    }
    return [];
  }

  private findTestFileByImport(sourceFilePath: string, cwd: string): string | null {
    const basename = path.basename(sourceFilePath, path.extname(sourceFilePath));
    for (const dir of importScanDirs(sourceFilePath, cwd)) {
      let entries: string[];
      try {
        entries = fs.readdirSync(dir);
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!IMPORT_SCAN_TEST_PATTERN.test(entry)) continue;
        const testPath = path.join(dir, entry);
        let content: string;
        try {
          content = fs.readFileSync(testPath, "utf-8");
        } catch {
          continue;
        }
        if (importsSourceBasename(content, basename)) {
          this.log(`Found test file via import scan: ${testPath}`);
          return testPath;
        }
      }
    }
    return null;
  }

  private async findTestFileByImportAsync(
    sourceFilePath: string,
    cwd: string,
  ): Promise<string | null> {
    const basename = path.basename(sourceFilePath, path.extname(sourceFilePath));
    for (const dir of importScanDirs(sourceFilePath, cwd)) {
      const testPaths = (await readDirNamesAsync(dir))
        .filter((entry) => IMPORT_SCAN_TEST_PATTERN.test(entry))
        .map((entry) => path.join(dir, entry));
      const match = await this.findImportingTestFile(testPaths, basename);
      if (match) return match;
    }
    return null;
  }

  private async findImportingTestFile(
    testPaths: readonly string[],
    basename: string,
  ): Promise<string | null> {
    for (const testPath of testPaths) {
      let content: string;
      try {
        content = await readFile(testPath, "utf-8");
      } catch {
        continue;
      }
      if (importsSourceBasename(content, basename)) {
        this.log(`Found test file via import scan: ${testPath}`);
        return testPath;
      }
    }
    return null;
  }

  private async resolveExec(
    runner: string,
    config: RunnerConfig,
    testFile: string,
    cwd: string,
  ): Promise<{ command: string; args: string[] }> {
    if (runner === "phpunit") {
      const suffix = process.platform === "win32" ? ".bat" : "";
      const vendorBin = path.join(cwd, "vendor", "bin", `phpunit${suffix}`);
      if (await pathExists(vendorBin)) {
        return { command: vendorBin, args: config.args(testFile, cwd) };
      }
      return { command: "phpunit", args: config.args(testFile, cwd) };
    }

    const binName = config.binName ?? runner;
    const suffix = process.platform === "win32" ? ".cmd" : "";
    const localBin = path.join(cwd, "node_modules", ".bin", binName + suffix);

    if (await pathExists(localBin)) {
      return { command: localBin, args: stripWrapperArgs(binName, config.args(testFile, cwd)) };
    }

    const globalBin = await findGlobalBinary(binName);
    if (globalBin) {
      return { command: globalBin, args: stripWrapperArgs(binName, config.args(testFile, cwd)) };
    }

    return { command: config.command, args: config.args(testFile, cwd) };
  }

  private emptyResult(
    testFile: string,
    sourceFile: string,
    runner: string,
    error?: string,
  ): TestResult {
    return {
      file: testFile,
      sourceFile,
      runner,
      passed: 0,
      failed: 0,
      skipped: 0,
      failures: [],
      error,
    };
  }

  private truncateStack(stack?: string): string | undefined {
    if (!stack) return undefined;
    const lines = stack.split("\n").slice(0, 3);
    return lines.join("\n").slice(0, 500);
  }

  private failedKey(cwd: string, runner: string): string {
    return `${path.resolve(cwd)}:${runner}`;
  }

  private recordResult(cwd: string, runner: string, testFile: string, result: TestResult): void {
    const key = this.failedKey(cwd, runner);
    const abs = path.resolve(testFile);
    const set = this.failedTestsByRunner.get(key) ?? new Set<string>();

    if (result.failed > 0) {
      set.add(abs);
      this.failedTestsByRunner.set(key, set);
      return;
    }

    if (set.has(abs)) {
      set.delete(abs);
      if (set.size === 0) this.failedTestsByRunner.delete(key);
      else this.failedTestsByRunner.set(key, set);
    }
  }
}
