import * as fs from "node:fs";
import { pathExists } from "../../path-exists.ts";
import { loadRuleIdLanguageSuffixes } from "../rule-id-normalize.ts";
import * as path from "node:path";
import { obj, opt, str, unknown, compile } from "@earendil-works/pi-schema";
import {
  type AstGrepNapi,
  loadAstGrepNapi,
  type SgNode,
  type SgRoot,
} from "../../deps/ast-grep-napi.ts";
import { errorMessage } from "@choco-pi/shared/value-guards";
import { minimatch } from "../../deps/minimatch.ts";
import { nativeRuleConfig } from "./native-rule-config.ts";
import { type AstGrepRuleSource, getAstGrepRuleSourcesAsync } from "../../sgconfig.ts";
import { logLatency } from "../../latency-logger.ts";
import { isProjectExecutionAllowed } from "../../project-trust.ts";
import { hasEslintConfigAsync } from "../../tool-policy.ts";
import { enabledAuxiliaryLspServerIds } from "../auxiliary-lsp.ts";
import { classifyDefect } from "../diagnostic-taxonomy.ts";
import { recordDegradationOnce } from "../../degradation-ledger.ts";
import { isAuxiliaryLspAlive } from "../../lsp/index.ts";
import { resolveAstGrepNativeExe } from "../../lsp/wait-policy/index.ts";
import { PRIORITY } from "../priorities.ts";
import type { Diagnostic, DispatchContext, RunnerDefinition, RunnerResult } from "../types.ts";
import { nonEmpty } from "../utils/falsy-fallback.ts";
import {
  calculateRuleComplexity,
  isOverlyBroadPattern,
  isStructuredRule,
  loadYamlRules,
  loadYamlRulesFresh,
  MAX_BLOCKING_RULE_COMPLEXITY,
  type YamlRule,
} from "./yaml-rule-parser.ts";
import { semanticFromDiagnostics } from "./utils/runner-result.ts";

function logNativeRejection(
  log: ((msg: string) => void) | undefined,
  ruleId: string,
  reason: string,
) {
  log?.(`ast-grep-napi: rule "${ruleId}" rejected by native engine (${reason})`);
}

function findRuleMatches(
  rootNode: SgNode,
  rule: YamlRule,
  log: ((msg: string) => void) | undefined,
): SgNode[] {
  const nativeConfig = nativeRuleConfig(rule);
  if (nativeConfig.kind === "invalid") {
    logNativeRejection(log, rule.id, nativeConfig.reason);
    return [];
  }
  try {
    return rootNode.findAll(nativeConfig.config);
  } catch (err) {
    logNativeRejection(log, rule.id, errorMessage(err));
    return [];
  }
}

const defaultUnsupportedLanguageLog = new Set<string>();
const UNSUPPORTED_RULE_ID_SAMPLE_SIZE = 5;

export function resetAstGrepUnsupportedLanguageLog(): void {
  defaultUnsupportedLanguageLog.clear();
}

let sg: AstGrepNapi | undefined;
let sgLoadPromise: Promise<AstGrepNapi | undefined> | undefined;
let sgSessionHold = false;
let sgHoldReason: "transient" | "genuine" | undefined;

const TRANSIENT_ERRNO_ALLOWLIST = new Set(["EMFILE", "EBUSY", "EAGAIN", "EPERM", "ETXTBSY"]);

const KNOWN_GENUINE_NATIVE_LOAD_MESSAGES = [
  /cannot find native binding/i,
  /failed to load native binding/i,
];

interface ErrorChain {
  codes: string[];
  messages: string[];
}

const ErrorCauseSchema = obj(
  {
    code: opt(str()),
    cause: opt(unknown()),
  },
  { open: true },
);
const isErrorCause = compile(ErrorCauseSchema).check;

function describeThrownValue(cause: unknown): string {
  return String(cause);
}

function collectErrorChain(cause: unknown): ErrorChain {
  const codes: string[] = [];
  const messages: string[] = [];
  let current: unknown = cause;
  const seen = new Set<unknown>();
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    if (!(current instanceof Error)) {
      messages.push(describeThrownValue(current));
      break;
    }
    messages.push(current.message);
    const candidate: unknown = current;
    if (!isErrorCause(candidate)) break;
    if (candidate.code !== undefined) codes.push(candidate.code);
    current = candidate.cause;
  }
  return { codes, messages };
}

function classifyAstGrepLoadFailure(cause: unknown): "transient" | "genuine" {
  const { codes, messages } = collectErrorChain(cause);
  const hasKnownGenuineMessage = messages.some((message) =>
    KNOWN_GENUINE_NATIVE_LOAD_MESSAGES.some((pattern) => pattern.test(message)),
  );
  if (hasKnownGenuineMessage) return "genuine";
  const hasTransientErrno = codes.some((code) => TRANSIENT_ERRNO_ALLOWLIST.has(code));
  return hasTransientErrno ? "transient" : "genuine";
}

function recordAstGrepUnavailableOnce(reason: "transient" | "genuine"): void {
  recordDegradationOnce({
    kind: "ast-grep-napi-unavailable",
    subject: "ast-grep-napi",
    reason:
      reason === "genuine"
        ? "native addon failed to load (durable for this session)"
        : "native addon load hit a transient error (durable for this session — see sgSessionHold doc)",
  });
}

export async function loadSg(): Promise<AstGrepNapi | undefined> {
  if (sg) return sg;
  if (sgLoadPromise) return sgLoadPromise;
  if (sgSessionHold) {
    recordAstGrepUnavailableOnce(sgHoldReason ?? "genuine");
    return undefined;
  }

  const task = (async (): Promise<AstGrepNapi | undefined> => {
    try {
      const loaded = await loadAstGrepNapi();
      sg = loaded;
      return loaded;
    } catch (err) {
      const reason = classifyAstGrepLoadFailure(err);
      sgSessionHold = true;
      sgHoldReason = reason;
      recordAstGrepUnavailableOnce(reason);
      return undefined;
    }
  })();
  sgLoadPromise = task;
  void task.finally(() => {
    if (sgLoadPromise === task) sgLoadPromise = undefined;
  });
  return task;
}

export function resetAstGrepNapiLoadState(): void {
  sgSessionHold = false;
  sgHoldReason = undefined;
}

const SUPPORTED_EXTS = [".ts", ".tsx", ".js", ".jsx", ".css", ".html", ".htm"];

const MAX_MATCHES_PER_RULE = 10;

const MAX_TOTAL_DIAGNOSTICS = 50;

const LINTER_OVERLAP = new Set([
  "getter-return",
  "no-array-constructor",
  "no-async-promise-executor",
  "no-await-in-loop",
  "no-case-declarations",
  "no-compare-neg-zero",
  "no-cond-assign",
  "no-constant-condition",
  "no-constructor-return",
  "no-dupe-args",
  "no-dupe-keys",
  "no-extra-boolean-cast",
  "no-new-symbol",
  "no-new-wrappers",
  "no-prototype-builtins",
]);

const NON_SUPPRESSIBLE = new Set(["empty-catch", "no-discarded-error", "unchecked-throwing-call"]);

function defaultFixSuggestion(defectClass: string, ruleId: string): string {
  if (defectClass === "silent-error") {
    return "Handle the error path explicitly: log context and rethrow or return a typed error result.";
  }
  if (defectClass === "secrets") {
    return "Remove hardcoded secret material and load values from env/secret manager.";
  }
  if (defectClass === "injection") {
    return "Avoid dynamic execution/interpolation here; use parameterized APIs or strict allowlists.";
  }
  if (defectClass === "async-misuse") {
    return "Make async flow explicit: await consistently and handle rejection/error paths.";
  }
  if (ruleId.includes("unsafe") || ruleId.includes("security")) {
    return "Refactor to a safer API usage with explicit validation and bounded behavior.";
  }
  return "Refactor this pattern to the safer equivalent used in the codebase.";
}

function explicitRuleFixSuggestion(rule: YamlRule): string | undefined {
  const raw = (rule.fix ?? rule.note ?? "").trim();
  if (!raw) return undefined;
  const oneLine = raw.replace(/\s+/g, " ").trim();
  return oneLine.length > 240 ? `${oneLine.slice(0, 237)}...` : oneLine;
}

function normalizeRuleId(ruleId: string): string {
  return ruleId.replace(/-js$/, "");
}

function relativeForIgnoreGlob(filePath: string, root: string): string {
  const rel = path.relative(root, filePath);
  return (rel.startsWith("..") ? filePath : rel).split(path.sep).join("/");
}

function matchesRuleIgnores(
  filePath: string,
  root: string,
  patterns: string[] | undefined,
): boolean {
  if (!patterns || patterns.length === 0) return false;
  const rel = relativeForIgnoreGlob(filePath, root);
  return patterns.some((pattern) => minimatch(rel, pattern, { dot: true }));
}

export function canHandle(filePath: string): boolean {
  return SUPPORTED_EXTS.includes(path.extname(filePath).toLowerCase());
}

export function ruleLanguageForFile(
  filePath: string,
): "typescript" | "tsx" | "javascript" | undefined {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".ts":
      return "typescript";
    case ".tsx":
      return "tsx";
    case ".js":
    case ".jsx":
      return "javascript";
    default:
      return undefined;
  }
}

export function getLang(
  filePath: string,
  sgModule: AstGrepNapi,
): { parse: (src: string) => SgRoot } | undefined {
  const ext = path.extname(filePath).toLowerCase();
  const parserFor = (lang: AstGrepNapi["Lang"][keyof AstGrepNapi["Lang"]]) => ({
    parse: (src: string): SgRoot => sgModule.parse(lang, src),
  });
  switch (ext) {
    case ".ts":
      return parserFor(sgModule.Lang.TypeScript);
    case ".tsx":
      return parserFor(sgModule.Lang.Tsx);
    case ".js":
    case ".jsx":
      return parserFor(sgModule.Lang.JavaScript);
    case ".css":
      return parserFor(sgModule.Lang.Css);
    case ".html":
    case ".htm":
      return parserFor(sgModule.Lang.Html);
    default:
      return undefined;
  }
}

export interface AstGrepEvaluateOptions {
  blockingOnly?: boolean;
  maxMatchesPerRule?: number;
  maxTotalDiagnostics?: number;
  projectRoot?: string;
  log?: (message: string) => void;
  unsupportedLanguageLog?: Set<string>;
}

function duplicateRuleIds(rules: YamlRule[]): string[] {
  const counts = new Map<string, number>();
  for (const rule of rules) {
    counts.set(rule.id, (counts.get(rule.id) ?? 0) + 1);
  }
  return Array.from(counts)
    .filter(([, count]) => count > 1)
    .map(([id]) => id)
    .sort((a, b) => a.localeCompare(b));
}

function appendDuplicateRuleDiagnostics(
  diagnostics: Diagnostic[],
  seenRuleIds: Set<string>,
  duplicateIds: string[],
  source: AstGrepRuleSource,
  filePath: string,
  maxTotalDiagnostics: number,
): boolean {
  const sourceLabel = `${source.origin} ${source.tier} rules`;
  for (const ruleId of duplicateIds) {
    diagnostics.push({
      id: `ast-grep-napi-config-duplicate-${source.origin}-${source.tier}-${ruleId}`,
      message: `Duplicate ast-grep rule id "${ruleId}" in ${sourceLabel}`,
      filePath,
      line: 1,
      column: 1,
      severity: "error",
      semantic: "blocking",
      tool: "ast-grep-napi",
      rule: ruleId,
      defectClass: "correctness",
      fixable: false,
      autoFixAvailable: false,
      fixSuggestion: `Give every rule in ${sourceLabel} a unique id`,
    });
    seenRuleIds.add(ruleId);
    if (diagnostics.length >= maxTotalDiagnostics) return true;
  }
  return false;
}

export function normalizeRuleSeverity(raw: string | undefined): Diagnostic["severity"] {
  switch (raw) {
    case "error":
    case "warning":
    case "info":
    case "hint":
      return raw;
    case undefined:
    default:
      return "warning";
  }
}

interface RuleEvaluationContext {
  filePath: string;
  rootNode: ReturnType<SgRoot["root"]>;
  ignoreRoot: string;
  fileLang: ReturnType<typeof ruleLanguageForFile>;
  blockingOnly: boolean;
  suppressLinterOverlap: boolean;
  maxMatchesPerRule: number;
  maxTotalDiagnostics: number;
  log: ((message: string) => void) | undefined;
  unsupportedLanguageLog: Set<string>;
  newlyUnsupported: Map<string, string[]>;
  diagnostics: Diagnostic[];
  seenRuleIds: Set<string>;
}

function flushUnsupportedRuleSkips(context: RuleEvaluationContext): void {
  const { newlyUnsupported, unsupportedLanguageLog } = context;
  if (newlyUnsupported.size === 0) return;
  const firstSeenLanguages = Array.from(newlyUnsupported.entries()).filter(
    ([language]) => !unsupportedLanguageLog.has(language),
  );
  for (const [language] of firstSeenLanguages) unsupportedLanguageLog.add(language);
  newlyUnsupported.clear();
  if (firstSeenLanguages.length === 0) return;
  logLatency({
    type: "phase",
    phase: "astgrep_napi_unsupported_rules_skipped",
    filePath: context.filePath,
    durationMs: 0,
    metadata: {
      skippedByLanguage: Object.fromEntries(
        firstSeenLanguages.map(([language, ruleIds]) => [
          language,
          { count: ruleIds.length, ruleIds: ruleIds.slice(0, UNSUPPORTED_RULE_ID_SAMPLE_SIZE) },
        ]),
      ),
    },
  });
}

function noteUnsupportedRule(context: RuleEvaluationContext, key: string, ruleId: string): void {
  if (context.unsupportedLanguageLog.has(key)) return;
  const ids = context.newlyUnsupported.get(key) ?? [];
  ids.push(ruleId);
  context.newlyUnsupported.set(key, ids);
}

function unsupportedLanguageKey(
  ruleLang: string | undefined,
  fileLang: RuleEvaluationContext["fileLang"],
): string | undefined {
  if (!ruleLang) return undefined;
  if (ruleLang !== "typescript" && ruleLang !== "tsx" && ruleLang !== "javascript") return ruleLang;
  if (!fileLang || ruleLang === fileLang) return undefined;
  if (fileLang === "tsx" && ruleLang === "typescript") return undefined;
  return `mismatch:${ruleLang}->${fileLang}`;
}

function isSuppressedLinterOverlap(context: RuleEvaluationContext, ruleId: string): boolean {
  const normalized = normalizeRuleId(ruleId);
  return (
    context.suppressLinterOverlap &&
    LINTER_OVERLAP.has(normalized) &&
    !NON_SUPPRESSIBLE.has(normalized)
  );
}

function isRuleFilteredOut(context: RuleEvaluationContext, rule: YamlRule): boolean {
  if (context.blockingOnly && rule.severity !== "error") return true;
  if (matchesRuleIgnores(context.filePath, context.ignoreRoot, rule.ignores)) return true;
  if (isSuppressedLinterOverlap(context, rule.id)) return true;
  if (rule.rule && isOverlyBroadPattern(rule.rule.pattern) && !isStructuredRule(rule)) return true;
  const languageKey = unsupportedLanguageKey(rule.language?.toLowerCase(), context.fileLang);
  if (languageKey) {
    noteUnsupportedRule(context, languageKey, rule.id);
    return true;
  }
  if (!rule.rule) return true;
  return context.blockingOnly && calculateRuleComplexity(rule.rule) > MAX_BLOCKING_RULE_COMPLEXITY;
}

function ruleMatchDiagnostic(rule: YamlRule, match: SgNode, filePath: string): Diagnostic {
  const range = match.range();
  const severity = normalizeRuleSeverity(rule.severity);
  const semantic = severity === "error" ? "blocking" : "warning";
  const ruleMessage = nonEmpty(rule.message) ?? rule.id;
  const defectClass = classifyDefect(rule.id, "ast-grep-napi", ruleMessage);
  const ruleFix = explicitRuleFixSuggestion(rule);
  return {
    id: `ast-grep-napi-${range.start.line}-${rule.id}`,
    message: `[${nonEmpty(rule.metadata?.category) ?? "slop"}] ${ruleMessage}`,
    filePath,
    line: range.start.line + 1,
    column: range.start.column + 1,
    severity,
    semantic,
    tool: "ast-grep-napi",
    rule: rule.id,
    defectClass,
    fixable: !!ruleFix,
    autoFixAvailable: false,
    fixKind: ruleFix ? "suggestion" : undefined,
    fixSuggestion:
      semantic === "blocking" ? (ruleFix ?? defaultFixSuggestion(defectClass, rule.id)) : ruleFix,
  };
}

function appendRuleMatches(context: RuleEvaluationContext, rule: YamlRule): void {
  try {
    const matches = findRuleMatches(context.rootNode, rule, context.log);
    for (const match of matches.slice(0, context.maxMatchesPerRule)) {
      if (context.diagnostics.length >= context.maxTotalDiagnostics) return;
      context.diagnostics.push(ruleMatchDiagnostic(rule, match, context.filePath));
    }
  } catch {}
}

function claimRuleId(context: RuleEvaluationContext, rule: YamlRule, duplicates: Set<string>) {
  if (duplicates.has(rule.id) || context.seenRuleIds.has(rule.id)) return false;
  context.seenRuleIds.add(rule.id);
  return true;
}

async function loadSourceRules(source: AstGrepRuleSource): Promise<YamlRule[] | undefined> {
  try {
    const loader = source.origin === "project" ? loadYamlRulesFresh : loadYamlRules;
    return await loader(source.dir);
  } catch {
    return undefined;
  }
}

async function evaluateRuleSource(
  context: RuleEvaluationContext,
  source: AstGrepRuleSource,
): Promise<boolean> {
  const rules = await loadSourceRules(source);
  if (!rules) return false;
  const duplicates = duplicateRuleIds(rules);
  const { diagnostics, seenRuleIds, filePath, maxTotalDiagnostics } = context;
  if (
    appendDuplicateRuleDiagnostics(
      diagnostics,
      seenRuleIds,
      duplicates,
      source,
      filePath,
      maxTotalDiagnostics,
    )
  ) {
    return true;
  }
  const duplicateSet = new Set(duplicates);
  for (const rule of rules) {
    if (!claimRuleId(context, rule, duplicateSet) || isRuleFilteredOut(context, rule)) continue;
    appendRuleMatches(context, rule);
    if (diagnostics.length >= maxTotalDiagnostics) break;
  }
  return false;
}

export async function evaluateAstGrepRules(
  filePath: string,
  rootNode: ReturnType<SgRoot["root"]>,
  cwd: string,
  kind: string | undefined,
  options: AstGrepEvaluateOptions = {},
): Promise<Diagnostic[]> {
  await loadRuleIdLanguageSuffixes();
  const ignoreRoot = options.projectRoot ?? cwd;
  const [suppressLinterOverlap, ruleSources] = await Promise.all([
    kind === "jsts" ? hasEslintConfigAsync(cwd) : false,
    getAstGrepRuleSourcesAsync(ignoreRoot),
  ]);
  const context: RuleEvaluationContext = {
    filePath,
    rootNode,
    ignoreRoot,
    fileLang: ruleLanguageForFile(filePath),
    blockingOnly: options.blockingOnly === true,
    suppressLinterOverlap,
    maxMatchesPerRule: options.maxMatchesPerRule ?? MAX_MATCHES_PER_RULE,
    maxTotalDiagnostics: options.maxTotalDiagnostics ?? MAX_TOTAL_DIAGNOSTICS,
    log: options.log,
    unsupportedLanguageLog: options.unsupportedLanguageLog ?? defaultUnsupportedLanguageLog,
    newlyUnsupported: new Map(),
    diagnostics: [],
    seenRuleIds: new Set(),
  };
  for (const source of ruleSources) {
    if (await evaluateRuleSource(context, source)) break;
  }
  flushUnsupportedRuleSkips(context);
  return context.diagnostics;
}

const MAX_SCANNABLE_FILE_BYTES = 1024 * 1024;

function skippedResult(): RunnerResult {
  return { status: "skipped", diagnostics: [], semantic: "none" };
}

async function astGrepLspHandlesFile(ctx: DispatchContext): Promise<boolean> {
  if (!isProjectExecutionAllowed()) return false;

  const astGrepLspEnabled = enabledAuxiliaryLspServerIds((f) => ctx.pi?.getFlag?.(f)).includes(
    "ast-grep",
  );
  if (!astGrepLspEnabled) return false;
  if (await isAuxiliaryLspAlive("ast-grep", ctx.filePath)) return true;
  return Boolean(resolveAstGrepNativeExe()) || (await ctx.hasTool("ast-grep"));
}

async function readScannableContent(ctx: DispatchContext): Promise<string | undefined> {
  try {
    const stats = await fs.promises.stat(ctx.filePath);
    if (stats.size > MAX_SCANNABLE_FILE_BYTES) return undefined;
  } catch {
    return undefined;
  }
  const contentFromFacts = ctx.facts.getFileFact(ctx.filePath, "file.content");
  if (contentFromFacts !== undefined && contentFromFacts !== null) return contentFromFacts;
  try {
    return await fs.promises.readFile(ctx.filePath, "utf-8");
  } catch {
    return undefined;
  }
}

function parseRootNode(
  lang: NonNullable<ReturnType<typeof getLang>>,
  content: string,
): ReturnType<SgRoot["root"]> | undefined {
  let root: SgRoot;
  try {
    root = lang.parse(content);
  } catch {
    return undefined;
  }
  try {
    return root.root();
  } catch {
    return undefined;
  }
}

const astGrepNapiRunner: RunnerDefinition = {
  id: "ast-grep-napi",
  appliesTo: ["jsts"],
  priority: PRIORITY.SPECIALIZED_ANALYSIS,
  enabledByDefault: true,
  parsesTextOnly: true,

  skipTestFiles: true,

  async run(ctx: DispatchContext): Promise<RunnerResult> {
    if (!canHandle(ctx.filePath)) return skippedResult();
    if (await astGrepLspHandlesFile(ctx)) return skippedResult();

    const sgModule = await loadSg();
    if (!sgModule) return skippedResult();

    if (!(await pathExists(ctx.filePath))) return skippedResult();

    const lang = getLang(ctx.filePath, sgModule);
    if (!lang) return skippedResult();

    const content = await readScannableContent(ctx);
    if (content === undefined) return skippedResult();

    const rootNode = parseRootNode(lang, content);
    if (!rootNode) return skippedResult();

    const diagnostics = await evaluateAstGrepRules(ctx.filePath, rootNode, ctx.cwd, ctx.kind, {
      blockingOnly: ctx.blockingOnly,
      projectRoot: ctx.projectRoot,
      log: (message: string) => {
        ctx.log(message);
      },
    });

    const hasBlocking = diagnostics.some((d) => d.semantic === "blocking");
    return {
      status: hasBlocking ? "failed" : "succeeded",
      diagnostics,
      semantic: semanticFromDiagnostics(hasBlocking, diagnostics.length),
    };
  },
};

export default astGrepNapiRunner;
