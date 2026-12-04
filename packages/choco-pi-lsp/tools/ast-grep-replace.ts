import { nonEmptyOr } from "./shared.ts";
import { isRuntimeString, type ProtocolDictionary, type RuntimeValue } from "./runtime-values.ts";
import { isStringArray } from "../clients/runtime-guards.ts";

import { arr, bool, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { hostParams } from "./schema-bridge.ts";
import type { AstGrepClient } from "../clients/ast-grep-client.ts";
import {
  astGrepRemediationHint,
  classifyAstGrepError,
  logAstGrepToolEvent,
  type AstGrepToolOutcome,
} from "../clients/ast-grep-tool-logger.ts";
import { hasStructuralIntent, synthesizeReplaceRule } from "../clients/ast-grep-yaml-synth.ts";
import { compactRenderResult } from "./render-compact.ts";

function errorTextWithHint(raw: string): string {
  const hint = astGrepRemediationHint(classifyAstGrepError(raw));
  return hint ? `Error: ${raw}\n\n${hint}` : `Error: ${raw}`;
}
import { LANGUAGES } from "./shared.ts";

interface AstGrepReplaceRequest {
  pattern: string;
  rewrite: string;
  lang: string;
  paths: string[] | undefined;
  applyFlag: boolean;
  strictness: string | undefined;
  insideKind: string | undefined;
  hasKind: string | undefined;
  hasDescendantKind: string | undefined;
  follows: string | undefined;
  precedes: string | undefined;
}

function optionalStringParam(value: RuntimeValue): string | undefined {
  return isRuntimeString(value) ? value : undefined;
}

function readAstGrepReplaceRequest(params: ProtocolDictionary): AstGrepReplaceRequest {
  return {
    pattern: optionalStringParam(params.pattern) ?? "",
    rewrite: optionalStringParam(params.rewrite) ?? "",
    lang: (optionalStringParam(params.lang) ?? "").replace(/^"|"$/g, ""),
    paths: isStringArray(params.paths) ? params.paths : undefined,
    applyFlag: params.apply === true,
    strictness: optionalStringParam(params.strictness),
    insideKind: optionalStringParam(params.inside_kind),
    hasKind: optionalStringParam(params.has_kind),
    hasDescendantKind: optionalStringParam(params.has_descendant_kind),
    follows: optionalStringParam(params.follows),
    precedes: optionalStringParam(params.precedes),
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

type ReplaceOutcomeLogger = (
  outcome: AstGrepToolOutcome,
  details?: { matchCount?: number; truncated?: boolean; errorRaw?: string },
) => void;

function createReplaceOutcomeLogger(
  request: AstGrepReplaceRequest,
  startedAt: number,
): ReplaceOutcomeLogger {
  return (outcome, details = {}) => {
    try {
      logAstGrepToolEvent({
        tool: "ast_grep_replace",
        lang: request.lang,
        pattern: request.pattern,
        patternLineCount: lineCount(request.pattern),
        rewrite: request.rewrite,
        rewriteLineCount: lineCount(request.rewrite),
        pathsCount: request.paths?.length ?? 1,
        applied: request.applyFlag,
        outcome,
        errorKind: outcome === "error" ? classifyAstGrepError(details.errorRaw) : undefined,
        errorRaw: details.errorRaw,
        matchCount: details.matchCount ?? 0,
        truncated: details.truncated ?? false,
        durationMs: Date.now() - startedAt,
      });
    } catch {}
  };
}

function replaceErrorResult(text: string, details: { stalePreview?: boolean } = {}) {
  return { content: [{ type: "text" as const, text }], isError: true, details };
}

async function runStructuralReplace(
  astGrepClient: AstGrepClient,
  request: AstGrepReplaceRequest,
  searchPaths: string[],
  logOutcome: ReplaceOutcomeLogger,
) {
  let ruleYaml: string;
  try {
    ruleYaml = synthesizeReplaceRule(request);
  } catch (err) {
    logOutcome("error", { errorRaw: String(err) });
    return replaceErrorResult(`Error synthesizing rule: ${String(err)}`);
  }
  const ruleResult = await astGrepClient.replaceWithRule(ruleYaml, searchPaths, request.applyFlag);
  if (ruleResult.stalePreview) {
    logOutcome("error", { errorRaw: "stale_preview" });
    return replaceErrorResult(
      "Stale preview — pattern no longer matches. Re-run with apply: false.",
      { stalePreview: true },
    );
  }
  if (ruleResult.error) {
    logOutcome("error", { errorRaw: ruleResult.error });
    return replaceErrorResult(errorTextWithHint(ruleResult.error));
  }
  const output = astGrepClient.formatMatches(ruleResult.matches, !request.applyFlag, true);
  logOutcome(ruleResult.matches.length === 0 ? "no_matches" : "success", {
    matchCount: ruleResult.matches.length,
  });
  return {
    content: [{ type: "text" as const, text: output }],
    details: { matchCount: ruleResult.matches.length, applied: request.applyFlag },
  };
}

async function runPatternReplace(
  astGrepClient: AstGrepClient,
  request: AstGrepReplaceRequest,
  searchPaths: string[],
  logOutcome: ReplaceOutcomeLogger,
) {
  const { pattern, rewrite, lang, applyFlag, strictness } = request;
  const result = await astGrepClient.replace(pattern, rewrite, lang, searchPaths, applyFlag, {
    strictness,
  });
  if (result.stalePreview) {
    logOutcome("error", { errorRaw: "stale_preview" });
    return replaceErrorResult(
      "Stale preview — the pattern no longer matches any files. The file content has changed since your last apply: false preview. Re-run with apply: false to get a fresh preview before applying.",
      { stalePreview: true },
    );
  }
  if (result.error) {
    logOutcome("error", { errorRaw: result.error });
    return replaceErrorResult(errorTextWithHint(result.error));
  }
  const output = astGrepClient.formatMatches(result.matches, !applyFlag, true);
  logOutcome(result.matches.length === 0 ? "no_matches" : "success", {
    matchCount: result.matches.length,
    truncated: result.truncated,
  });
  return {
    content: [{ type: "text" as const, text: output }],
    details: {
      matchCount: result.matches.length,
      totalMatches: result.totalMatches,
      truncated: result.truncated,
      applied: applyFlag,
    },
  };
}

const AST_GREP_REPLACE_DESCRIPTION =
  "Replace code using AST-aware pattern matching. IMPORTANT: Use specific AST patterns, not text. Dry-run by default (use apply=true to apply).\n\n" +
  "✅ GOOD patterns (single AST node):\n" +
  "  - pattern='console.log($MSG)' rewrite='logger.info($MSG)'\n" +
  "  - pattern='var $X' rewrite='let $X'\n" +
  "  - pattern='function $NAME() { }' rewrite='' (delete)\n\n" +
  "❌ BAD patterns (will error):\n" +
  "  - Raw text without code structure\n" +
  '  - Missing parentheses: use it($TEST) not it"text"\n' +
  "  - Incomplete code fragments\n\n" +
  "Always use 'paths' to scope to specific files/folders. Dry-run first to preview changes.";

const renderAstGrepReplaceResult = compactRenderResult<{
  matchCount?: number;
  applied?: boolean;
  stalePreview?: boolean;
}>(({ details, isError, text }) => {
  if (details?.stalePreview) {
    return `ast_grep_replace — stale preview, re-run with apply:false`;
  }
  if (isError) {
    return `ast_grep_replace — ${text.split("\n")[0] ?? "error"}`;
  }
  const n = details?.matchCount ?? 0;
  const state = details?.applied ? "applied" : "preview";
  return `ast_grep_replace — ${n} match${n === 1 ? "" : "es"}, ${state}`;
});

const AST_GREP_REPLACE_PARAMETERS = hostParams(
  obj({
    pattern: str({
      description: "AST pattern to match (be specific with context)",
    }),
    rewrite: str({
      description: "Replacement using meta-variables from pattern",
    }),
    lang: oneOf(LANGUAGES, {
      description: "Target language",
    }),
    paths: opt(arr(str(), { description: "Specific files/folders" })),
    inside_kind: opt(
      str({
        description:
          "Restrict matches to nodes inside an ancestor of this AST node kind. Synthesizes a YAML rule.",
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
          "Restrict matches to nodes that immediately follow a sibling matching this pattern.",
      }),
    ),
    precedes: opt(
      str({
        description:
          "Restrict matches to nodes that immediately precede a sibling matching this pattern.",
      }),
    ),
    apply: opt(bool({ description: "Apply changes (default: false)" })),
    strictness: opt(
      oneOf(["smart", "relaxed", "ast", "cst", "signature", "template"], {
        description:
          "Pattern matching strictness. 'smart' (default) ignores comments and whitespace. 'relaxed' also ignores unnamed nodes like punctuation. 'ast' ignores all whitespace.",
      }),
    ),
  }),
);

export function createAstGrepReplaceTool(astGrepClient: AstGrepClient) {
  return {
    name: "ast_grep_replace" as const,
    label: "Replace code patterns",
    description: AST_GREP_REPLACE_DESCRIPTION,
    promptSnippet: "AST-aware structural find-and-replace",
    renderResult: renderAstGrepReplaceResult,
    parameters: AST_GREP_REPLACE_PARAMETERS,
    async execute(
      _toolCallId: string,
      params: ProtocolDictionary,
      _signal: AbortSignal,
      _onUpdate: RuntimeValue,
      ctx: { cwd?: string },
    ) {
      const request = readAstGrepReplaceRequest(params);
      const logOutcome = createReplaceOutcomeLogger(request, Date.now());
      if (!(await astGrepClient.ensureAvailable())) {
        logOutcome("error", { errorRaw: "ast-grep CLI not found" });
        return replaceErrorResult("ast-grep CLI not found. Install: npm i -D @ast-grep/cli");
      }
      const searchPaths = request.paths?.length ? request.paths : [nonEmptyOr(ctx.cwd, ".")];
      if (hasStructuralIntent(request)) {
        return runStructuralReplace(astGrepClient, request, searchPaths, logOutcome);
      }
      return runPatternReplace(astGrepClient, request, searchPaths, logOutcome);
    },
  };
}
