import type { LSPDiagnostic } from "../../lsp/client.ts";
import type { Diagnostic } from "../types.ts";

interface LspSeverityMap {
  [severity: number]: "error" | "warning" | "hint";
}

interface LspSemanticMap {
  [severity: number]: "blocking" | "warning";
}

const SEVERITY_BY_LSP_LEVEL: LspSeverityMap = {
  1: "error",
  2: "warning",
  4: "hint",
};

const SEMANTIC_BY_LSP_LEVEL: LspSemanticMap = {
  1: "blocking",
  2: "warning",
};

export interface ConvertLspDiagnosticsOptions {
  tool?: string;
  scanOrigin?: string;
  fixSuggestionByIndex?: Map<number, string>;
}

export function convertLspDiagnostics(
  diags: LSPDiagnostic[],
  filePath: string,
  options: ConvertLspDiagnosticsOptions = {},
): Diagnostic[] {
  const tool = options.tool ?? "lsp";
  return diags
    .filter((d) => d.range?.start?.line !== undefined)
    .map((d, idx) => {
      const severity: "error" | "warning" | "info" | "hint" =
        SEVERITY_BY_LSP_LEVEL[d.severity] ?? "info";
      const semantic = SEMANTIC_BY_LSP_LEVEL[d.severity] ?? "none";
      const code = String(d.code ?? "unknown");
      const source = d.source ?? tool;
      const hasSuggestion = options.fixSuggestionByIndex?.has(idx) ?? false;
      return {
        id: `${tool}:${code}:${d.range.start.line}`,
        message: d.message,
        filePath,
        line: d.range.start.line + 1,
        column: d.range.start.character + 1,
        severity,
        semantic,
        tool,
        rule: `${source}:${code}`,
        fixable: hasSuggestion,
        autoFixAvailable: false,
        fixKind: hasSuggestion ? "suggestion" : undefined,
        fixSuggestion: options.fixSuggestionByIndex?.get(idx),
        scanOrigin: options.scanOrigin,
      } satisfies Diagnostic;
    });
}
