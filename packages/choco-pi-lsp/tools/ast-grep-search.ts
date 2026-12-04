import { nonEmptyOr } from "./shared.ts";
import { includePropertiesWhen } from "../clients/optional-properties.ts";
import type { RuntimeValue } from "./runtime-values.ts";
import { isRuntimeNumber, isRuntimeString } from "./runtime-values.ts";

import { arr, bool, num, obj, oneOf, opt, str, type Static } from "@earendil-works/pi-schema";
import { hostParams } from "./schema-bridge.ts";
import type { AstGrepClient } from "../clients/ast-grep-client.ts";
import type { AstGrepMatch } from "../clients/ast-grep-types.ts";
import {
  astGrepRemediationHint,
  classifyAstGrepError,
  logAstGrepToolEvent,
  type AstGrepToolOutcome,
} from "../clients/ast-grep-tool-logger.ts";
import { hasStructuralIntent, synthesizeRule } from "../clients/ast-grep-yaml-synth.ts";
import type { SearchReadLocation } from "../clients/search-read-registration.ts";
import { isAtOrAboveHomeDir } from "../clients/path-utils.ts";
import { compactRenderResult } from "./render-compact.ts";
import { combineAbortSignals } from "../clients/deadline-utils.ts";
import { LANGUAGES } from "./shared.ts";

function errorTextWithHint(raw: string): string {
  const hint = astGrepRemediationHint(classifyAstGrepError(raw));
  return hint ? `Error: ${raw}\n\n${hint}` : `Error: ${raw}`;
}

export function _telemetryErrorForTest(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  return raw.replace(/\0/g, "\\0").slice(0, 2_000);
}

export function _telemetryClassificationErrorForTest(raw: string | undefined): string | undefined {
  return raw?.replace(/\0/g, "");
}

function toSearchReads(matches: AstGrepMatch[]): SearchReadLocation[] {
  const out: SearchReadLocation[] = [];
  for (const m of matches) {
    const span = toLineSpan(m);
    if (!span) continue;
    out.push({
      file: span.file,
      startLine: span.startLine,
      endLine: span.endLine,
    });
  }
  return out;
}

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;
const MAX_PATHS = 200;
const AST_GREP_SEARCH_TIMEOUT_MS = 30_000;

function formatGroupedByFile(matches: AstGrepMatch[]): string {
  const byFile = new Map<string, AstGrepMatch[]>();
  for (const m of matches) {
    if (!m.file) continue;
    const list = byFile.get(m.file);
    if (list) list.push(m);
    else byFile.set(m.file, [m]);
  }
  const total = matches.length;
  const fileCount = byFile.size;
  const lines = [
    `${fileCount} file${fileCount === 1 ? "" : "s"}, ${total} match${total === 1 ? "" : "es"}:`,
  ];
  for (const [file, group] of byFile) {
    const locs = group
      .map((m) => {
        const line = (m.range?.start?.line ?? 0) + 1;
        const col = (m.range?.start?.column ?? 0) + 1;
        return `L${line}:${col}`;
      })
      .join(", ");
    lines.push(`${file} (${group.length}): ${locs}`);
  }
  return lines.join("\n");
}

type MatchLocation = {
  file: string;
  line: number;
  endLine: number;
  readSlice: { path: string; offset: number; limit: number };
};

const DEFAULT_READ_SLICE_MARGIN = 3;
const MAX_READ_SLICE_MARGIN = 20;
const MAX_RAW_RULE_CHARS = 100_000;

function rawRuleValidationError(rule: string | undefined): string | null {
  if (rule === undefined) return null;
  if (rule.includes("\0")) return "rule contains a NUL byte";
  if (rule.length > MAX_RAW_RULE_CHARS) return "rule is too long";
  return null;
}

function patternValidationError(pattern: string): string | null {
  if (pattern.includes("\0")) return "pattern contains a NUL byte";
  if (pattern.length > 4_000) return "pattern is too long";
  return null;
}

function toLineSpan(
  match: AstGrepMatch,
): { file: string; startLine: number; endLine: number } | null {
  const start = match.range?.start?.line;
  if (!match.file || !isRuntimeNumber(start)) return null;
  const end = match.range?.end?.line;
  return {
    file: match.file,
    startLine: start + 1,
    endLine: (isRuntimeNumber(end) ? end : start) + 1,
  };
}

function toMatchLocations(
  matches: AstGrepMatch[],
  contextLines: number | undefined,
): MatchLocation[] {
  const margin =
    isRuntimeNumber(contextLines) && Number.isFinite(contextLines)
      ? Math.min(MAX_READ_SLICE_MARGIN, Math.max(0, Math.floor(contextLines)))
      : DEFAULT_READ_SLICE_MARGIN;
  const out: MatchLocation[] = [];
  for (const match of matches) {
    const span = toLineSpan(match);
    if (!span) continue;
    const offset = Math.max(1, span.startLine - margin);
    out.push({
      file: span.file,
      line: span.startLine,
      endLine: span.endLine,
      readSlice: {
        path: span.file,
        offset,
        limit: span.endLine - offset + 1 + margin,
      },
    });
  }
  return out;
}

function suggestedDump(lang: string) {
  return {
    tool: "ast_grep_dump",
    lang,
    note: "Run ast_grep_dump on a small representative source snippet (not a whole file) to inspect AST node kinds before retrying ast_grep_search.",
  };
}

function lineCount(value: string): number {
  if (!value) return 0;
  let lines = 1;
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) === 10) lines++;
  }
  return lines;
}

function looksLikeRuleYamlOrPlainText(pattern: string): boolean {
  const text = pattern.trim();
  if (!text) return true;

  const lower = text.toLowerCase();
  if (/(^|\n)\s*(id|language|rule|rules|kind|pattern|message|severity)\s*:/.test(lower)) {
    return true;
  }

  if (/\b(id|language|rule|rules|kind|pattern|message|severity)\s*:\s*[a-z0-9_-]+/i.test(text)) {
    return true;
  }

  if (/^[-*]\s+/.test(text)) return true;

  const hasAstSignals = /[$(){}[\].;:'"`]/.test(text);
  const hasWhitespace = /\s/.test(text);
  if (hasWhitespace && !hasAstSignals) return true;

  return false;
}

const NO_MATCH_FALLBACK_HINT =
  "Hint: No matches. Retry once with a smaller valid AST pattern scoped to the same paths (for example a call like `foo($$$ARGS)`, an import statement, or `function $NAME($$$ARGS) { $$$BODY }`). If you're actually looking for a name/usage rather than a structural pattern, prefer symbol_search (ranked identifier search) or module_report (file outline) over another AST retry; lsp_navigation operation=references finds exact call sites once you have a definition. If that also fails, use grep for text search, or ast_grep_dump on a small representative snippet to inspect node kinds.";

function regexMisuseHint(src: string): string | null {
  if (/\\[wWdDsSbB]/.test(src)) {
    return 'Hint: "\\w", "\\d", "\\s", "\\b" are regex escapes. ast-grep matches AST nodes, not text — use $VAR for identifiers, $$$ for node lists, or switch to grep for text search.';
  }
  if (/\[[a-zA-Z0-9]-[a-zA-Z0-9]\]/.test(src)) {
    return 'Hint: "[a-z]" and similar character classes are regex, not AST. Use $VAR to match any identifier, or switch to grep for text search.';
  }
  if (!src.includes("$") && /\w\.[*+]/.test(src)) {
    return 'Hint: ".*" and ".+" are regex wildcards. In ast-grep use $$$ for multiple AST nodes and $VAR for a single node. For text patterns, switch to grep.';
  }
  if (/^[-\w.*]+\|[-\w.*|]+$/.test(src)) {
    return 'Hint: "|" is regex alternation and does NOT work in ast-grep patterns. Options: (a) fire one ast_grep_search per alternative, or (b) switch to grep with a regex pattern like "foo|bar".';
  }
  return null;
}

interface IncompleteDeclarationHint {
  langs: readonly string[];
  matches: (src: string) => boolean;
  hint: (src: string) => string;
}

const INCOMPLETE_DECLARATION_HINTS: readonly IncompleteDeclarationHint[] = [
  {
    langs: ["python"],
    matches: (src) => (src.startsWith("def ") || src.startsWith("async def ")) && src.endsWith(":"),
    hint: (src) => `Hint: Remove trailing colon from Python patterns. Try: "${src.slice(0, -1)}"`,
  },
  {
    langs: ["python"],
    matches: (src) => src.startsWith("class ") && src.endsWith(":"),
    hint: (src) => `Hint: Remove trailing colon from class patterns. Try: "${src.slice(0, -1)}"`,
  },
  {
    langs: ["javascript", "typescript", "tsx"],
    matches: (src) => /^(export\s+)?(async\s+)?function\s+\$[A-Z_]+\s*$/i.test(src),
    hint: () => 'Hint: Function patterns need params and body. Try "function $NAME($$$) { $$$ }"',
  },
  {
    langs: ["go"],
    matches: (src) => /^func\s+\$[A-Z_]+\s*$/i.test(src),
    hint: () => 'Hint: Go function patterns need params and body. Try "func $NAME($$$) { $$$ }"',
  },
  {
    langs: ["rust"],
    matches: (src) => /^fn\s+\$[A-Z_]+\s*$/i.test(src),
    hint: () => 'Hint: Rust fn patterns need params and body. Try "fn $NAME($$$) { $$$ }"',
  },
];

function incompleteDeclarationHint(src: string, lang: string): string | null {
  const entry = INCOMPLETE_DECLARATION_HINTS.find(
    (candidate) => candidate.langs.includes(lang) && candidate.matches(src),
  );
  return entry ? entry.hint(src) : null;
}

function getPatternHint(pattern: string, lang: string, selector?: string): string {
  if (selector) {
    return `Hint: selector=${JSON.stringify(selector)} narrows the AST node kind searched; it does not extract fields from matches. Retry once without selector, or use a selector that is the outer node kind you want to match.`;
  }
  const src = pattern.trim();
  return regexMisuseHint(src) ?? incompleteDeclarationHint(src, lang) ?? NO_MATCH_FALLBACK_HINT;
}

const AST_GREP_SEARCH_DESCRIPTION =
  "Search code using AST-aware pattern matching. IMPORTANT: Use specific AST patterns, NOT text search.\n\n" +
  "✅ GOOD patterns (complete AST shapes; $$$ accepts zero or more nodes):\n" +
  "  - function $NAME($$$ARGS) { $$$BODY } (function declaration)\n" +
  "  - fetchMetrics($$$ARGS)             (call with any arguments)\n" +
  '  - import { $$$NAMES } from "module-name" (exact string-literal import)\n' +
  "  - console.log($MSG)                 (method call)\n\n" +
  "❌ BAD patterns (multiple nodes / raw text):\n" +
  '  - it"test name"                     (missing parens - use it($TEST))\n' +
  "  - console.log without args           (incomplete code)\n" +
  "  - arbitrary text without code structure\n\n" +
  'Metavariables match AST nodes, not text inside quoted string literals: `from "$PATH"` matches the literal text $PATH. Use an exact quoted string for a known import, or grep for wildcard text. ' +
  "Use 'paths' to scope to specific files/folders. " +
  "Use 'node_kind' to find every node of a known AST kind, or 'ast_grep_dump' first when the kind is unknown. " +
  "Avoid 'selector' unless you know the exact AST node kind; it narrows matching and does not extract fields. " +
  'If this tool is inactive, call lsp_activate_tools with tools=["ast_grep_search"]; activation takes effect next turn. If zero matches, retry once with a simpler AST pattern, then use ast_grep_dump on a small representative snippet before falling back to grep.';

interface SearchRenderDetails {
  matchCount?: number;
  totalMatches?: number;
  truncated?: boolean;
  valid?: boolean;
  validateOnly?: boolean;
  mode?: string;
  applied?: boolean;
}

function matchCountSummary(details: SearchRenderDetails | undefined): string {
  const count = details?.matchCount ?? 0;
  const total = details?.totalMatches;
  const ofTotal = isRuntimeNumber(total) && total > count ? ` of ${total}` : "";
  const applied = details?.applied ? " (applied)" : "";
  return `ast_grep_search — ${count}${ofTotal} match${count === 1 && !ofTotal ? "" : "es"}${applied}`;
}

const renderAstGrepSearchResult = compactRenderResult<SearchRenderDetails>(
  ({ details, isError, text }) => {
    if (details?.validateOnly) {
      const mode = details.mode ?? "pattern";
      return details.valid
        ? `ast_grep_search — valid ${mode}`
        : `ast_grep_search — invalid ${mode}`;
    }
    if (isError) {
      return `ast_grep_search — ${text.split("\n")[0] ?? "error"}`;
    }
    return matchCountSummary(details);
  },
);

const AstGrepSearchParameterSchema = obj({
  pattern: opt(
    str({
      description:
        "AST pattern (use function/class/call context, not text). Required unless `rule` or `node_kind` is provided. Do not put metavariables inside quoted string literals; they match literally.",
    }),
  ),
  lang: oneOf(LANGUAGES, {
    description: "Target language",
  }),
  paths: opt(
    arr(str(), {
      maxItems: MAX_PATHS,
      description: `Specific files/folders to search (max ${MAX_PATHS} entries)`,
    }),
  ),
  selector: opt(
    str({
      description:
        "Advanced: restrict search to a specific AST node kind (for example 'call_expression' or 'function_declaration'). This narrows matching; it does not extract fields from matches.",
    }),
  ),
  context: opt(
    num({
      description: "Show N lines before/after each match for context",
    }),
  ),
  node_kind: opt(
    str({
      description:
        "Expert grammar-specific escape hatch: find every node of this exact AST kind (for example `call_expression`) without writing a pattern. Node kinds are not universal across languages; use ast_grep_dump to discover them. Mutually exclusive with `pattern` and `rule`; can be combined with structural constraints.",
    }),
  ),
  inside_kind: opt(
    str({
      description:
        'Restrict matches to nodes inside an ancestor of this AST node kind. Example: `inside_kind: "function_declaration"` finds the pattern only when it appears inside a function body. Searches all ancestors (stopBy: end), not just the immediate parent. Synthesizes a YAML rule — takes precedence over `selector` and `strictness`.',
    }),
  ),
  has_kind: opt(
    str({
      description:
        'Restrict matches to nodes whose immediate child has this AST node kind (ast-grep default stopBy: neighbor). Example: `has_kind: "await_expression"`.',
    }),
  ),
  has_descendant_kind: opt(
    str({
      description:
        "Restrict matches to nodes containing this AST node kind anywhere in their descendants. Explicit recursive form (`stopBy: end`); use this instead of `has_kind` when nesting is not immediate.",
    }),
  ),
  follows: opt(
    str({
      description:
        'Restrict matches to nodes that immediately follow a sibling matching this pattern. Example: `follows: "return $X"` finds the pattern only when preceded by a return statement.',
    }),
  ),
  precedes: opt(
    str({
      description:
        "Restrict matches to nodes that immediately precede a sibling matching this pattern.",
    }),
  ),
  rule: opt(
    str({
      description:
        "Raw ast-grep YAML rule. When provided, routes through `sg scan --config` instead of `sg run -p`, unlocking the full rule DSL. Takes precedence over `pattern` and structural-intent params. The YAML must include `id` and `language` fields.",
    }),
  ),
  skip: opt(
    num({
      description:
        "Match offset for pagination. Skip the first N matches and return the next page. Use when results are truncated — increment by the page size to retrieve subsequent pages.",
    }),
  ),
  max_matches: opt(
    num({
      description: `Cap on matches returned per call (default ${DEFAULT_PAGE_SIZE}, max ${MAX_PAGE_SIZE}). Lower it to keep a broad search compact; raise it to page less. Also sets the pagination step for skip.`,
    }),
  ),
  group_by_file: opt(
    bool({
      description:
        "Render results grouped by file (one line per file with L<line>:<col> locations) instead of each match's body. Compact distribution view for high-volume searches; match read-slices remain in details.matchLocations.",
    }),
  ),
  strictness: opt(
    oneOf(["smart", "relaxed", "ast", "cst", "signature", "template"], {
      description:
        "Pattern matching strictness. 'smart' (default) ignores comments and whitespace. 'relaxed' also ignores unnamed nodes like punctuation — useful when optional trailing commas cause misses. 'ast' ignores all whitespace. 'signature' matches only structural shape, ignoring bodies.",
    }),
  ),
  validate_only: opt(
    bool({
      description:
        "Validate/compile the pattern or rule without scanning project files. Helps distinguish a bad pattern/rule from a real no-match result.",
    }),
  ),
});

type AstGrepSearchParams = Static<typeof AstGrepSearchParameterSchema>;

const AST_GREP_SEARCH_PARAMETERS = hostParams(AstGrepSearchParameterSchema);

interface AstGrepSearchRequest {
  pattern: string;
  lang: string;
  nodeKind: string;
  rawPaths: RuntimeValue;
  paths?: string[];
  selector?: string;
  context?: number;
  skipOffset: number;
  maxMatches?: number;
  groupByFile?: boolean;
  strictness?: string;
  rule?: string;
  insideKind?: string;
  hasKind?: string;
  hasDescendantKind?: string;
  follows?: string;
  precedes?: string;
  validateOnly?: boolean;
}

function readAstGrepSearchRequest(params: AstGrepSearchParams): AstGrepSearchRequest {
  return {
    pattern: params.pattern ?? "",
    lang: params.lang.replace(/^"|"$/g, ""),
    nodeKind: params.node_kind?.trim() ?? "",
    rawPaths: params.paths,
    paths: params.paths,
    selector: params.selector,
    context: params.context,
    skipOffset: Math.max(0, Math.floor(params.skip ?? 0)),
    maxMatches: params.max_matches,
    groupByFile: params.group_by_file,
    strictness: params.strictness,
    rule: params.rule,
    insideKind: params.inside_kind,
    hasKind: params.has_kind,
    hasDescendantKind: params.has_descendant_kind,
    follows: params.follows,
    precedes: params.precedes,
    validateOnly: params.validate_only,
  };
}

type SearchOutcomeLogger = (
  outcome: AstGrepToolOutcome,
  details?: { matchCount?: number; truncated?: boolean; errorRaw?: string },
) => void;

function createSearchOutcomeLogger(
  request: AstGrepSearchRequest,
  startedAt: number,
): SearchOutcomeLogger {
  return (outcome, details = {}) => {
    try {
      const errorRaw = _telemetryErrorForTest(details.errorRaw);
      const classificationError = _telemetryClassificationErrorForTest(details.errorRaw);
      logAstGrepToolEvent({
        tool: "ast_grep_search",
        lang: request.lang,
        pattern: request.pattern,
        patternLineCount: lineCount(request.pattern),
        pathsCount: request.paths?.length ?? 1,
        outcome,
        errorKind: outcome === "error" ? classifyAstGrepError(classificationError) : undefined,
        errorRaw,
        matchCount: details.matchCount ?? 0,
        truncated: details.truncated ?? false,
        durationMs: Date.now() - startedAt,
      });
    } catch (err) {
      try {
        process.emitWarning(`ast_grep_search telemetry failed: ${String(err)}`, {
          code: "CHOCO_PI_LSP_AST_GREP_SEARCH_TELEMETRY_FAILED",
        });
      } catch {}
    }
  };
}

interface SearchRun {
  client: AstGrepClient;
  request: AstGrepSearchRequest;
  rawRule: string | undefined;
  hasRawRule: boolean;
  hasPattern: boolean;
  hasNodeKind: boolean;
  cwd: string;
  abortSignal: AbortSignal | undefined;
  executionOptions: { signal: AbortSignal | undefined; deadlineAt: number };
  logOutcome: SearchOutcomeLogger;
}

interface SearchRejection {
  errorRaw: string;
  text: string;
}

function plainRejection(errorRaw: string): SearchRejection {
  return { errorRaw, text: `Error: ${errorRaw}` };
}

function rejectSearch(run: SearchRun, rejection: SearchRejection) {
  run.logOutcome("error", { errorRaw: rejection.errorRaw });
  return {
    content: [{ type: "text" as const, text: rejection.text }],
    isError: true,
    details: {},
  };
}

function abortedSearch(run: SearchRun) {
  return rejectSearch(run, plainRejection("operation aborted"));
}

function hasInvalidPaths(rawPaths: RuntimeValue): boolean {
  if (rawPaths === undefined) return false;
  return (
    !Array.isArray(rawPaths) ||
    rawPaths.length > MAX_PATHS ||
    rawPaths.some((value) => !isRuntimeString(value))
  );
}

function searchInputError(run: SearchRun): string | null {
  const { request } = run;
  if (hasInvalidPaths(request.rawPaths)) {
    return `paths must contain at most ${MAX_PATHS} string entries`;
  }
  const rawRuleError = rawRuleValidationError(run.rawRule);
  if (rawRuleError) return rawRuleError;
  if (!run.hasPattern && !run.hasRawRule && !run.hasNodeKind) {
    return "pattern is required unless rule or node_kind is provided";
  }
  const patternError = patternValidationError(request.pattern);
  if (request.pattern.trim() && patternError) return patternError;
  if (!request.lang.trim()) return "lang is required";
  return null;
}

function homeScanRejection(cwd: string): SearchRejection {
  return {
    errorRaw: "defaulted cwd resolves at or above home directory",
    text: `Refused: no \`paths\` given and the working directory (${cwd}) resolves at or above the home directory — searching it would scan every unrelated tree under your home. Pass explicit \`paths\`, or run from a project directory.`,
  };
}

function preSpawnRejection(run: SearchRun): SearchRejection | null {
  if (!run.hasRawRule && run.hasPattern && looksLikeRuleYamlOrPlainText(run.request.pattern)) {
    return {
      errorRaw: "pattern looks like rule YAML or plain text (rejected pre-spawn)",
      text: "Error: ast_grep_search expects a valid AST code pattern, not plain text/rule YAML. Use patterns like `function $NAME($$$ARGS) { $$$BODY }` or use grep/read for plain text diagnostics.",
    };
  }
  if (!run.request.paths?.length && isAtOrAboveHomeDir(run.cwd)) {
    return homeScanRejection(run.cwd);
  }
  if (run.hasNodeKind && run.hasPattern) {
    return plainRejection("node_kind cannot be combined with pattern");
  }
  if (run.hasNodeKind && run.hasRawRule) {
    return plainRejection("node_kind cannot be combined with rule");
  }
  return null;
}

function pageSizeFor(maxMatches: number | undefined): number {
  const requested =
    isRuntimeNumber(maxMatches) && Number.isFinite(maxMatches)
      ? Math.floor(maxMatches)
      : DEFAULT_PAGE_SIZE;
  return Math.max(1, Math.min(MAX_PAGE_SIZE, requested));
}

type RuleResolution =
  | { ok: true; rule: string | undefined }
  | { ok: false; rejection: SearchRejection };

function wantsSynthesizedRule(run: SearchRun): boolean {
  const { request } = run;
  return (
    run.hasNodeKind ||
    hasStructuralIntent({
      nodeKind: request.nodeKind,
      insideKind: request.insideKind,
      hasKind: request.hasKind,
      hasDescendantKind: request.hasDescendantKind,
      follows: request.follows,
      precedes: request.precedes,
    })
  );
}

function resolveEffectiveRule(run: SearchRun): RuleResolution {
  if (run.hasRawRule) return { ok: true, rule: run.rawRule };
  if (!wantsSynthesizedRule(run)) return { ok: true, rule: undefined };
  const { request } = run;
  try {
    return {
      ok: true,
      rule: synthesizeRule({
        pattern: run.hasPattern ? request.pattern : undefined,
        nodeKind: run.hasNodeKind ? request.nodeKind : undefined,
        lang: request.lang,
        insideKind: request.insideKind,
        hasKind: request.hasKind,
        hasDescendantKind: request.hasDescendantKind,
        follows: request.follows,
        precedes: request.precedes,
      }),
    };
  } catch (err) {
    return {
      ok: false,
      rejection: { errorRaw: String(err), text: `Error synthesizing rule: ${String(err)}` },
    };
  }
}

async function validateSearchInput(run: SearchRun, effectiveRule: string | undefined) {
  const { request } = run;
  const validation = effectiveRule?.trim()
    ? await run.client.validateRule(effectiveRule, run.executionOptions)
    : await run.client.validatePattern(request.pattern, request.lang, {
        selector: request.selector,
        strictness: request.strictness,
        ...run.executionOptions,
      });
  const mode = effectiveRule ? "rule" : "pattern";
  if (!validation.valid) {
    run.logOutcome("error", { errorRaw: validation.error });
    return {
      content: [
        {
          type: "text" as const,
          text: `Invalid ast-grep ${mode}: ${validation.error ?? "unknown error"}`,
        },
      ],
      isError: true,
      details: { valid: false, validateOnly: true },
    };
  }
  run.logOutcome("success", { matchCount: 0 });
  const warning =
    "warning" in validation && isRuntimeString(validation.warning) ? validation.warning : undefined;
  return {
    content: [
      {
        type: "text" as const,
        text: `Valid ast-grep ${mode}.${warning ? ` Warning: ${warning}` : ""}`,
      },
    ],
    details: {
      valid: true,
      validateOnly: true,
      mode,
      ...includePropertiesWhen(warning, () => ({ warning })),
    },
  };
}

interface SearchPage {
  page: AstGrepMatch[];
  hasMore: boolean;
  remaining: number;
}

function paginate(matches: AstGrepMatch[], skipOffset: number, pageSize: number): SearchPage {
  const afterSkip = matches.slice(skipOffset);
  return {
    page: afterSkip.slice(0, pageSize),
    hasMore: afterSkip.length > pageSize,
    remaining: matches.length - skipOffset,
  };
}

function formatPage(run: SearchRun, page: AstGrepMatch[], pageSize: number): string {
  return run.request.groupByFile
    ? formatGroupedByFile(page)
    : run.client.formatMatches(page, false, false, pageSize);
}

function paginationNote(paged: SearchPage, skipOffset: number, pageSize: number): string {
  if (!paged.hasMore || paged.page.length === 0) return "";
  return `\n\n(Showing ${paged.page.length} of ${paged.remaining} remaining matches. Use skip=${skipOffset + pageSize} for the next page.)`;
}

function pageResult(run: SearchRun, paged: SearchPage, text: string, totalMatches: number) {
  const { page, hasMore } = paged;
  const { request } = run;
  run.logOutcome(page.length === 0 ? "no_matches" : "success", {
    matchCount: page.length,
    truncated: hasMore,
  });
  return {
    content: [{ type: "text" as const, text }],
    details: {
      matchCount: page.length,
      totalMatches,
      truncated: hasMore,
      hasMore,
      skip: request.skipOffset,
      groupByFile: request.groupByFile === true,
      searchReads: toSearchReads(page),
      matchLocations: toMatchLocations(page, request.context),
      suggestedDump: page.length === 0 ? suggestedDump(request.lang) : undefined,
    },
  };
}

async function searchByRule(run: SearchRun, rule: string, searchPaths: string[]) {
  if (run.abortSignal?.aborted) return abortedSearch(run);
  const ruleResult = await run.client.searchWithRule(rule, searchPaths, run.executionOptions);
  if (run.abortSignal?.aborted) return abortedSearch(run);
  if (ruleResult.error) {
    return rejectSearch(run, {
      errorRaw: ruleResult.error,
      text: errorTextWithHint(ruleResult.error),
    });
  }
  const { skipOffset } = run.request;
  const pageSize = pageSizeFor(run.request.maxMatches);
  const paged = paginate(ruleResult.matches, skipOffset, pageSize);
  const text = `${formatPage(run, paged.page, pageSize)}${paginationNote(paged, skipOffset, pageSize)}`;
  return pageResult(run, paged, text, ruleResult.totalMatches);
}

async function searchByPattern(run: SearchRun, searchPaths: string[]) {
  const { request } = run;
  if (run.abortSignal?.aborted) return abortedSearch(run);
  const result = await run.client.search(request.pattern, request.lang, searchPaths, {
    selector: request.selector,
    context: request.context,
    strictness: request.strictness,
    ...run.executionOptions,
  });
  if (run.abortSignal?.aborted) return abortedSearch(run);
  if (result.error) {
    return rejectSearch(run, { errorRaw: result.error, text: errorTextWithHint(result.error) });
  }
  const pageSize = pageSizeFor(request.maxMatches);
  const paged = paginate(result.matches, request.skipOffset, pageSize);
  paged.hasMore ||= result.truncated;
  const output = formatPage(run, paged.page, pageSize);
  const text =
    paged.page.length === 0
      ? `${output}\n\n${getPatternHint(request.pattern, request.lang, request.selector)}`
      : `${output}${paginationNote(paged, request.skipOffset, pageSize)}`;
  return pageResult(run, paged, text, result.matches.length);
}

async function runAstGrepSearch(run: SearchRun) {
  const inputError = searchInputError(run);
  if (inputError) return rejectSearch(run, plainRejection(inputError));
  if (run.abortSignal?.aborted) return abortedSearch(run);
  if (!(await run.client.ensureAvailable())) {
    return rejectSearch(run, {
      errorRaw: "ast-grep CLI not found",
      text: "ast-grep CLI not found. Install: npm i -D @ast-grep/cli",
    });
  }
  if (run.abortSignal?.aborted) return abortedSearch(run);
  const preSpawnBlock = preSpawnRejection(run);
  if (preSpawnBlock) return rejectSearch(run, preSpawnBlock);

  const searchPaths = run.request.paths?.length ? run.request.paths : [run.cwd];
  const resolution = resolveEffectiveRule(run);
  if (!resolution.ok) return rejectSearch(run, resolution.rejection);
  const effectiveRule = resolution.rule;

  if (run.request.validateOnly) return validateSearchInput(run, effectiveRule);
  if (effectiveRule && effectiveRule.trim().length > 0) {
    return searchByRule(run, effectiveRule, searchPaths);
  }
  return searchByPattern(run, searchPaths);
}

function createSearchRun(
  client: AstGrepClient,
  params: AstGrepSearchParams,
  signal: AbortSignal | undefined,
  ctx: { cwd?: string; signal?: AbortSignal },
): SearchRun {
  const abortSignal = combineAbortSignals(signal, ctx.signal);
  const startedAt = Date.now();
  const request = readAstGrepSearchRequest(params);
  const rawRule = isRuntimeString(request.rule) ? request.rule : undefined;
  return {
    client,
    request,
    rawRule,
    hasRawRule: Boolean(rawRule?.trim()),
    hasPattern: Boolean(request.pattern.trim()),
    hasNodeKind: request.nodeKind.length > 0,
    cwd: nonEmptyOr(ctx.cwd, "."),
    abortSignal,
    executionOptions: { signal: abortSignal, deadlineAt: startedAt + AST_GREP_SEARCH_TIMEOUT_MS },
    logOutcome: createSearchOutcomeLogger(request, startedAt),
  };
}

export function createAstGrepSearchTool(astGrepClient: AstGrepClient) {
  return {
    name: "ast_grep_search" as const,
    label: "Search code patterns",
    description: AST_GREP_SEARCH_DESCRIPTION,
    promptSnippet: "AST-aware structural code search",
    renderResult: renderAstGrepSearchResult,
    parameters: AST_GREP_SEARCH_PARAMETERS,
    async execute(
      _toolCallId: string,
      params: AstGrepSearchParams,
      _signal: AbortSignal | undefined,
      _onUpdate: RuntimeValue,
      ctx: { cwd?: string; signal?: AbortSignal },
    ) {
      const run = createSearchRun(astGrepClient, params, _signal, ctx);
      try {
        return await runAstGrepSearch(run);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return rejectSearch(run, plainRejection(message));
      }
    },
  };
}
