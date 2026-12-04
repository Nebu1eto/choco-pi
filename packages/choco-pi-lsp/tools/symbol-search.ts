import { nonEmptyOr } from "./shared.ts";
import { includePropertiesWhen } from "../clients/optional-properties.ts";
import type { RuntimeValue } from "./runtime-values.ts";

import * as path from "node:path";
import { arr, num, obj, opt, str } from "@earendil-works/pi-schema";
import { hostParams } from "./schema-bridge.ts";
import { symbolSearch, type SymbolSearchResult } from "../clients/lsp-engine.ts";
import { baseName, compactRenderResult } from "./render-compact.ts";
import { stringifySnakeCase } from "./output-keys.ts";

function suggestedNext(relPath: string) {
  return { tool: "module_report", path: relPath };
}

interface SymbolSearchParams {
  query: string;
  limit?: number;
  paths?: string[];
  lang?: string;
}

const renderSymbolSearchResult = compactRenderResult<{
  available?: boolean;
  query?: string;
  count?: number;
  hint?: string;
  unavailableReason?: string;
}>(({ details, isError }) => {
  if (isError || details?.available === false) {
    return `symbol_search "${details?.query ?? ""}" — unavailable${details?.hint ? `: ${details.hint}` : ""}`;
  }
  return `symbol_search "${details?.query ?? ""}"  ${details?.count ?? 0} file(s)`;
});

const SYMBOL_SEARCH_PARAMETERS = hostParams(
  obj(
    {
      query: str({
        description: "Identifier query with optional lang, file, or ext filters.",
      }),
      limit: opt(
        num({
          description: "Max files to return (default 20).",
        }),
      ),
      paths: opt(
        arr(str(), {
          description: "Glob patterns limiting files searched before ranking.",
        }),
      ),
      lang: opt(
        str({
          description: "Language identifier limiting search results.",
        }),
      ),
    },
    { open: true },
  ),
);

function coverageLine(coverage: SymbolSearchResult["coverage"]): string {
  if (!coverage) return "";
  const capped = coverage.truncated ? " (capped — results may be incomplete)" : "";
  return `Index covers ${coverage.files} files${capped}.`;
}

function unavailableSearchResult(result: SymbolSearchResult) {
  return {
    content: [
      {
        type: "text" as const,
        text: result.hint ?? "No word index for this workspace yet — retry shortly.",
      },
    ],
    isError: true,
    details: {
      available: false,
      query: result.query,
      hint: result.hint,
      unavailableReason: result.unavailableReason,
    },
  };
}

function emptySearchResult(result: SymbolSearchResult, query: string) {
  const coverage = coverageLine(result.coverage);
  return {
    content: [
      {
        type: "text" as const,
        text: `No files matched "${query}".${coverage ? `\n${coverage}` : ""}`,
      },
    ],
    details: {
      available: true,
      query: result.query,
      count: 0,
      coverage: result.coverage,
    },
  };
}

function rankedSearchLines(result: SymbolSearchResult, cwd: string): string[] {
  return [
    `Top ${result.results.length} file(s) for "${result.query}":`,
    ...result.results.map(
      (hit, i) =>
        `  ${i + 1}. ${path.relative(cwd, hit.file)} ` +
        `(score ${hit.score.toFixed(2)}, ${hit.hits} hit(s), line ${hit.startLine})`,
    ),
    ...(result.coverage ? [coverageLine(result.coverage)] : []),
  ];
}

function rankedSearchPayload(result: SymbolSearchResult, cwd: string) {
  return {
    available: true,
    query: result.query,
    coverage: result.coverage,
    results: result.results.map((hit) => {
      const relFile = path.relative(cwd, hit.file);
      return {
        file: relFile,
        score: hit.score,
        hits: hit.hits,
        startLine: hit.startLine,
        endLine: hit.endLine,
        ...includePropertiesWhen(hit.annotations, () => ({ annotations: hit.annotations })),
        suggestedNext: suggestedNext(relFile),
      };
    }),
  };
}

function rankedSearchResult(result: SymbolSearchResult, cwd: string) {
  const lines = rankedSearchLines(result, cwd);
  const payload = rankedSearchPayload(result, cwd);
  return {
    content: [
      { type: "text" as const, text: `${lines.join("\n")}\n\n${stringifySnakeCase(payload)}` },
    ],
    details: {
      available: true,
      query: result.query,
      count: result.results.length,
      coverage: result.coverage,
    },
  };
}

async function executeSymbolSearch(params: SymbolSearchParams, cwd: string) {
  let result: SymbolSearchResult;
  try {
    result = await symbolSearch(params.query, cwd, params.limit, {
      paths: params.paths,
      lang: params.lang,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      content: [
        {
          type: "text" as const,
          text: `Symbol search failed for "${params.query}": ${message}`,
        },
      ],
      isError: true,
      details: { available: false, query: params.query },
    };
  }
  if (!result.available) return unavailableSearchResult(result);
  if (result.results.length === 0) return emptySearchResult(result, params.query);
  return rankedSearchResult(result, cwd);
}

export function createSymbolSearchTool(getProjectRoot: () => string) {
  return {
    name: "symbol_search" as const,
    label: "Search symbols",
    description: "Find relevant files with a ranked identifier index.",
    promptSnippet: "Find relevant files by identifier.",
    renderResult: renderSymbolSearchResult,
    parameters: SYMBOL_SEARCH_PARAMETERS,
    execute(
      _toolCallId: string,
      params: SymbolSearchParams,
      _signal: AbortSignal | undefined,
      _onUpdate: RuntimeValue,
      ctx: { cwd?: string },
    ) {
      const cwd = nonEmptyOr(getProjectRoot(), nonEmptyOr(ctx.cwd, "."));
      return executeSymbolSearch(params, cwd);
    },
  };
}

export { baseName };
