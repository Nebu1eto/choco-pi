import { errorMessage } from "@choco-pi/shared/value-guards";
import { nonEmptyOr } from "./shared.ts";
import { includePropertiesWhen } from "../clients/optional-properties.ts";
import type { RuntimeValue } from "./runtime-values.ts";
import { isRuntimeNumber, isRuntimeString } from "./runtime-values.ts";

import * as path from "node:path";
import { arr, bool, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { hostParams } from "./schema-bridge.ts";
import { logLatency } from "../clients/latency-logger.ts";
import {
  moduleReport,
  readEnclosing,
  readSymbol,
  renderCompactModuleReport,
} from "../clients/module-report.ts";
import { baseName, compactRenderResult } from "./render-compact.ts";
import { stringifySnakeCase } from "./output-keys.ts";

function resolveFile(filePath: string, cwd: string | undefined): string {
  return path.isAbsolute(filePath) ? filePath : path.resolve(nonEmptyOr(cwd, "."), filePath);
}

interface ModuleReportParams {
  path: string;
  max_refs_per_symbol?: number;
  focus?: string;
  view?: "summary" | "default" | "compact";
  blast_radius?: boolean;
  blast_radius_depth?: number;
  call_graph?: boolean;
  max_call_graph_entries?: number;
}

type ModuleReport = Awaited<ReturnType<typeof moduleReport>>;

const renderModuleReportResult = compactRenderResult<{
  available?: boolean;
  staleness?: string;
  symbols?: number;
  exports?: number;
  callbacks?: number;
  view?: string;
}>(({ details, args, isError }) => {
  const base = baseName(args.path) || "module";
  if (isError || details?.available === false) {
    return `module_report ${base} — unavailable`;
  }
  const parts = [`${details?.symbols ?? 0} symbols`, `${details?.exports ?? 0} exports`];
  if (details?.callbacks) parts.push(`${details.callbacks} callbacks`);
  const view = details?.view && details.view !== "default" ? ` [${details.view}]` : "";
  return `module_report ${base}  ${parts.join(" · ")}${view}`;
});

const MODULE_REPORT_PARAMETERS = hostParams(
  obj({
    path: str({
      description: "Absolute or workspace-relative path to the source file.",
    }),
    max_refs_per_symbol: opt(
      num({
        description: "Cap on who-uses-this entries per symbol (default 10).",
      }),
    ),
    focus: opt(
      str({
        description: "Task hint used only to rank recommended reads.",
      }),
    ),
    view: opt(
      oneOf(["summary", "default", "compact"], {
        description: "Select summary, default JSON, or compact text output.",
      }),
    ),
    blast_radius: opt(
      bool({
        description: "Include ranked transitive module dependents.",
      }),
    ),
    blast_radius_depth: opt(
      num({
        description: "Max hops for the blast-radius walk (default 3). Only used with blast_radius.",
      }),
    ),
    call_graph: opt(
      bool({
        description: "Include bounded cached callers and callees.",
      }),
    ),
    max_call_graph_entries: opt(
      num({
        description: "Per-direction cap for call-graph relations (default 20).",
      }),
    ),
  }),
);

function moduleReportResult(report: ModuleReport, view: ModuleReportParams["view"]) {
  const text = view === "compact" ? renderCompactModuleReport(report) : stringifySnakeCase(report);
  return {
    content: [{ type: "text" as const, text }],
    isError: !report.available,
    details: {
      available: report.available,
      staleness: report.staleness,
      symbols: report.summary.symbols,
      exports: report.summary.exports,
      callbacks: report.callbacks.length,
      callbackSupport: report.callbackSupport,
      view: report.view ?? "default",
    },
  };
}

async function executeModuleReport(params: ModuleReportParams, absFile: string, cwd: string) {
  let report: ModuleReport;
  try {
    report = await moduleReport(absFile, cwd, {
      maxRefsPerSymbol: params.max_refs_per_symbol,
      focus: params.focus,
      view: params.view,
      blastRadius: params.blast_radius,
      blastRadiusDepth: params.blast_radius_depth,
      callGraph: params.call_graph,
      maxCallGraphEntries: params.max_call_graph_entries,
    });
  } catch (err) {
    return {
      content: [
        {
          type: "text" as const,
          text: `Module report failed for ${path.basename(absFile)}: ${errorMessage(err)}`,
        },
      ],
      isError: true,
      details: { available: false },
    };
  }
  return moduleReportResult(report, params.view);
}

export function createModuleReportTool(getProjectRoot: () => string) {
  return {
    name: "module_report" as const,
    label: "Module report",
    description: "Summarize a module's symbols, relationships, and risks.",
    promptSnippet: "Inspect a module's symbols and relationships.",
    renderResult: renderModuleReportResult,
    parameters: MODULE_REPORT_PARAMETERS,
    execute(
      _toolCallId: string,
      params: ModuleReportParams,
      _signal: AbortSignal | undefined,
      _onUpdate: RuntimeValue,
      ctx: { cwd?: string },
    ) {
      const absFile = resolveFile(params.path, ctx.cwd);
      const cwd = nonEmptyOr(getProjectRoot(), nonEmptyOr(ctx.cwd, "."));
      return executeModuleReport(params, absFile, cwd);
    },
  };
}

type ReadRecord = {
  name: string;
  kind: string;
  startLine: number;
  endLine: number;
};

type ReadRecorder = (filePath: string, symbol: ReadRecord) => void | Promise<void>;

async function recordReadCoverage(
  recordSymbolRead: ReadRecorder,
  result: {
    path: string;
    name?: string;
    kind?: string;
    startLine?: number;
    endLine?: number;
  },
  phase: string,
): Promise<boolean> {
  if (
    !result.name ||
    !result.kind ||
    !isRuntimeNumber(result.startLine) ||
    !isRuntimeNumber(result.endLine)
  ) {
    return false;
  }
  try {
    await recordSymbolRead(result.path, {
      name: result.name,
      kind: result.kind,
      startLine: result.startLine,
      endLine: result.endLine,
    });
    return true;
  } catch (err) {
    logLatency({
      type: "phase",
      phase,
      filePath: result.path,
      durationMs: 0,
      metadata: { error: errorMessage(err) },
    });
    return false;
  }
}

const READ_GUARD_WARNING =
  "\n\nWarning: read coverage recording failed; the returned body may not satisfy the edit guard.";

function guardWarning(readRecorded: boolean): string {
  return readRecorded ? "" : READ_GUARD_WARNING;
}

interface ReadSymbolParams {
  path: string;
  symbol: string;
  kind?: string;
}

type ReadSymbolResult = Awaited<ReturnType<typeof readSymbol>>;

const renderReadSymbolResult = compactRenderResult<{
  found?: boolean;
  name?: string;
  kind?: string;
  startLine?: number;
  endLine?: number;
}>(({ details, args, isError, lineCount }) => {
  const base = baseName(args.path);
  if (isError || details?.found === false) {
    const sym = isRuntimeString(args.symbol) ? args.symbol : "?";
    return `read_symbol "${sym}" ${base} — not found`;
  }
  const range =
    details?.startLine && details?.endLine
      ? `:${details.startLine}-${details.endLine} (${details.endLine - details.startLine + 1} lines)`
      : ` (${lineCount} lines)`;
  return `read_symbol ${details?.kind ?? ""} ${details?.name ?? ""}  ${base}${range}`.replace(
    /\s+/g,
    " ",
  );
});

const READ_SYMBOL_PARAMETERS = hostParams(
  obj(
    {
      path: str({
        description: "Absolute or workspace-relative path to the source file.",
      }),
      symbol: str({
        description: "Exact symbol, callback handle, or dotted member name.",
      }),
      kind: opt(
        str({
          description: "Symbol kind used to disambiguate matches.",
        }),
      ),
    },
    { open: true },
  ),
);

function symbolNotFoundText(result: ReadSymbolResult, symbol: string, fileName: string): string {
  const warningSuffix = result.warnings?.length ? ` Warnings: ${result.warnings.join("; ")}` : "";
  if (result.error) {
    return `Could not inspect ${fileName}: ${result.error}${warningSuffix}`;
  }
  const suggestionSuffix = result.suggestions?.length
    ? ` Did you mean: ${result.suggestions.join(", ")}?`
    : " Use module_report to list available symbols.";
  return `Symbol "${symbol}" not found in ${fileName}.${suggestionSuffix}${warningSuffix}`;
}

function symbolNotFoundResult(result: ReadSymbolResult, symbol: string, absFile: string) {
  return {
    content: [
      { type: "text" as const, text: symbolNotFoundText(result, symbol, path.basename(absFile)) },
    ],
    isError: true,
    details: {
      found: false,
      ...includePropertiesWhen(result.error, () => ({ error: result.error })),
      ...includePropertiesWhen(result.warnings, () => ({ warnings: result.warnings })),
      ...includePropertiesWhen(result.suggestions, () => ({
        suggestions: result.suggestions,
      })),
    },
  };
}

function symbolFoundResult(result: ReadSymbolResult, readRecorded: boolean) {
  const ambiguityNote = result.ambiguous
    ? ` (${result.ambiguous.count} matches — returned the ${result.kind}; pass \`kind\` to disambiguate: ${result.ambiguous.kinds.join(", ")})`
    : "";
  const header = `${result.kind} ${result.name}${ambiguityNote}  ${path.basename(result.path)}:${result.startLine}-${result.endLine}`;
  return {
    content: [
      {
        type: "text" as const,
        text: `${header}${guardWarning(readRecorded)}\n\n${result.source ?? ""}`,
      },
    ],
    details: {
      found: true,
      name: result.name,
      kind: result.kind,
      startLine: result.startLine,
      endLine: result.endLine,
      readRecorded,
      ...includePropertiesWhen(result.ambiguous, () => ({ ambiguous: result.ambiguous })),
    },
  };
}

async function executeReadSymbol(
  params: ReadSymbolParams,
  absFile: string,
  cwd: string,
  recordSymbolRead: ReadRecorder,
) {
  let result: ReadSymbolResult;
  try {
    result = await readSymbol(absFile, params.symbol, cwd, {
      kind: params.kind,
    });
  } catch (err) {
    return {
      content: [
        {
          type: "text" as const,
          text: `Read symbol failed for ${path.basename(absFile)}: ${errorMessage(err)}`,
        },
      ],
      isError: true,
      details: { found: false },
    };
  }
  if (!result.found) return symbolNotFoundResult(result, params.symbol, absFile);
  const readRecorded = await recordReadCoverage(
    recordSymbolRead,
    result,
    "read_symbol_guard_error",
  );
  return symbolFoundResult(result, readRecorded);
}

export function createReadSymbolTool(getProjectRoot: () => string, recordSymbolRead: ReadRecorder) {
  return {
    name: "read_symbol" as const,
    label: "Read symbol",
    description: "Read the verbatim source of one named symbol or callback.",
    promptSnippet: "Read one symbol's body instead of the whole file",
    renderResult: renderReadSymbolResult,
    parameters: READ_SYMBOL_PARAMETERS,
    execute(
      _toolCallId: string,
      params: ReadSymbolParams,
      _signal: AbortSignal | undefined,
      _onUpdate: RuntimeValue,
      ctx: { cwd?: string },
    ) {
      const absFile = resolveFile(params.path, ctx.cwd);
      const cwd = nonEmptyOr(getProjectRoot(), nonEmptyOr(ctx.cwd, "."));
      return executeReadSymbol(params, absFile, cwd, recordSymbolRead);
    },
  };
}

interface ReadEnclosingParams {
  path: string;
  line: number;
  kinds?: string[];
  max_lines?: number;
  on_oversize?: "error" | "slice" | "outline";
  around_line?: number;
}

type ReadEnclosingResult = Awaited<ReturnType<typeof readEnclosing>>;

const renderReadEnclosingResult = compactRenderResult<{
  found?: boolean;
  name?: string;
  kind?: string;
  line?: number;
  startLine?: number;
  endLine?: number;
}>(({ details, args, isError }) => {
  const base = baseName(args.path);
  if (isError || details?.found === false) {
    const ln = isRuntimeNumber(args.line) ? args.line : "?";
    return `read_enclosing ${base}:${ln} — no enclosing symbol`;
  }
  const range =
    details?.startLine && details?.endLine ? `:${details.startLine}-${details.endLine}` : "";
  return `read_enclosing ${details?.kind ?? ""} ${details?.name ?? ""}  ${base}${range}`.replace(
    /\s+/g,
    " ",
  );
});

const READ_ENCLOSING_PARAMETERS = hostParams(
  obj({
    path: str({
      description: "Absolute or workspace-relative path to the source file.",
    }),
    line: num({
      description: "1-based line number inside the desired symbol/callback.",
    }),
    kinds: opt(
      arr(str(), {
        description:
          "Optional kind filter, e.g. function, method, callback, class, object_property_callback.",
      }),
    ),
    max_lines: opt(
      num({
        description: "Optional maximum body size to return. Oversized matches obey on_oversize.",
      }),
    ),
    on_oversize: opt(
      oneOf(["error", "slice", "outline"], {
        description: "Oversize handling: error, bounded slice, or nested outline.",
      }),
    ),
    around_line: opt(
      num({
        description: "Maximum lines for on_oversize=slice; defaults to max_lines, then 80.",
      }),
    ),
  }),
);

function enclosingNotFoundText(result: ReadEnclosingResult, fileName: string): string {
  const warningSuffix = result.warnings?.length ? ` Warnings: ${result.warnings.join("; ")}` : "";
  if (!result.error) {
    return `No enclosing symbol/callback found in ${fileName}:${result.line}.${warningSuffix}`;
  }
  const outlineSuffix = result.outline?.length
    ? `\n\nNested outline:\n${stringifySnakeCase(result.outline)}`
    : "";
  return `Could not read enclosing range in ${fileName}:${result.line}: ${result.error}${warningSuffix}${outlineSuffix}`;
}

function enclosingNotFoundDetails(result: ReadEnclosingResult) {
  return {
    found: false,
    line: result.line,
    ...includePropertiesWhen(result.name, () => ({ name: result.name })),
    ...includePropertiesWhen(result.kind, () => ({ kind: result.kind })),
    ...includePropertiesWhen(result.startLine, () => ({ startLine: result.startLine })),
    ...includePropertiesWhen(result.endLine, () => ({ endLine: result.endLine })),
    ...includePropertiesWhen(result.enclosingStartLine, () => ({
      enclosingStartLine: result.enclosingStartLine,
    })),
    ...includePropertiesWhen(result.enclosingEndLine, () => ({
      enclosingEndLine: result.enclosingEndLine,
    })),
    ...includePropertiesWhen(result.selection, () => ({ selection: result.selection })),
    ...includePropertiesWhen(result.outline, () => ({ outline: result.outline })),
    ...includePropertiesWhen(result.error, () => ({ error: result.error })),
    ...includePropertiesWhen(result.warnings, () => ({ warnings: result.warnings })),
  };
}

function enclosingFoundResult(result: ReadEnclosingResult, readRecorded: boolean) {
  const range = result.partial
    ? `${result.startLine}-${result.endLine} (partial of ${result.enclosingStartLine}-${result.enclosingEndLine})`
    : `${result.startLine}-${result.endLine}`;
  const header = `${result.kind} ${result.name}  ${path.basename(result.path)}:${range}`;
  return {
    content: [
      {
        type: "text" as const,
        text: `${header}${guardWarning(readRecorded)}\n\n${result.source ?? ""}`,
      },
    ],
    details: {
      found: true,
      name: result.name,
      kind: result.kind,
      line: result.line,
      startLine: result.startLine,
      endLine: result.endLine,
      enclosingStartLine: result.enclosingStartLine,
      enclosingEndLine: result.enclosingEndLine,
      parentChain: result.parentChain,
      partial: result.partial,
      selection: result.selection,
      readRecorded,
      ...includePropertiesWhen(result.warnings, () => ({ warnings: result.warnings })),
    },
  };
}

async function executeReadEnclosing(
  params: ReadEnclosingParams,
  absFile: string,
  cwd: string,
  recordSymbolRead: ReadRecorder,
) {
  let result: ReadEnclosingResult;
  try {
    result = await readEnclosing(absFile, params.line, cwd, {
      kinds: params.kinds,
      maxLines: params.max_lines,
      onOversize: params.on_oversize,
      aroundLine: params.around_line,
    });
  } catch (err) {
    return {
      content: [
        {
          type: "text" as const,
          text: `Read enclosing failed for ${path.basename(absFile)}:${params.line}: ${errorMessage(err)}`,
        },
      ],
      isError: true,
      details: { found: false },
    };
  }
  if (!result.found) {
    return {
      content: [
        { type: "text" as const, text: enclosingNotFoundText(result, path.basename(absFile)) },
      ],
      isError: true,
      details: enclosingNotFoundDetails(result),
    };
  }
  const readRecorded = await recordReadCoverage(
    recordSymbolRead,
    result,
    "read_enclosing_guard_error",
  );
  return enclosingFoundResult(result, readRecorded);
}

export function createReadEnclosingTool(
  getProjectRoot: () => string,
  recordSymbolRead: ReadRecorder,
) {
  return {
    name: "read_enclosing" as const,
    label: "Read enclosing code",
    description: "Read the smallest useful symbol or callback enclosing a line.",
    promptSnippet: "Read the enclosing symbol or callback body for a line",
    renderResult: renderReadEnclosingResult,
    parameters: READ_ENCLOSING_PARAMETERS,
    execute(
      _toolCallId: string,
      params: ReadEnclosingParams,
      _signal: AbortSignal | undefined,
      _onUpdate: RuntimeValue,
      ctx: { cwd?: string },
    ) {
      const absFile = resolveFile(params.path, ctx.cwd);
      const cwd = nonEmptyOr(getProjectRoot(), nonEmptyOr(ctx.cwd, "."));
      return executeReadEnclosing(params, absFile, cwd, recordSymbolRead);
    },
  };
}
