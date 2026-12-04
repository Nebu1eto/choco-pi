import type { CacheManager } from "../clients/cache-manager.ts";
import type { RuntimeCoordinator } from "../clients/runtime-coordinator.ts";
import { arr, bool, num, obj, oneOf, opt, str, union } from "@earendil-works/pi-schema";
import { hostParams } from "./schema-bridge.ts";
import type {
  createLensDiagnosticsTool as createDiagnosticsImplementation,
  LSPServiceLike,
} from "./diagnostics-report.ts";
import { renderDiagnosticsReportResult } from "./diagnostics-report-render.ts";
import type { ProtocolDictionary, RuntimeValue } from "./runtime-values.ts";

const MAX_PATHS_ENTRIES = 200;

type DiagnosticsExecutable = ReturnType<typeof createDiagnosticsImplementation>;

const DIAGNOSTICS_REPORT_PARAMETERS = hostParams(
  obj({
    mode: opt(
      oneOf(["delta", "all", "full"], {
        description: "Scan current-turn, edited-file, or project-wide diagnostics.",
      }),
    ),
    refresh_runners: opt(
      union([bool(), oneOf(["cached", "cheap", "all", "none"])], {
        description: "Project analyzer refresh level for full mode.",
      }),
    ),
    max_project_files: opt(
      num({
        description: "Project-file cap for cheap analyzers.",
      }),
    ),
    max_lsp_files: opt(
      num({
        description: "File cap for the full LSP sweep.",
      }),
    ),
    include_generated: opt(
      bool({
        description: "Include generated-looking files in project analyzers.",
      }),
    ),
    severity: opt(
      oneOf(["error", "warning", "all"], {
        description: "Filter by severity (default: all).",
      }),
    ),
    paths: opt(
      arr(str(), {
        maxItems: MAX_PATHS_ENTRIES,
        description: `Limit diagnostics to at most ${MAX_PATHS_ENTRIES} files or directories.`,
      }),
    ),
  }),
);

export function createLensDiagnosticsTool(
  cacheManager: CacheManager,
  getCwd: () => string,
  getLspService?: () => LSPServiceLike,
  flushPending: () => Promise<void> = async () => {},
  nextWriteIndex?: () => number,
  captureLspStatusRepaint?: (ctx: RuntimeValue) => (() => void) | undefined,
  getRuntime?: () => RuntimeCoordinator | undefined,
) {
  let implementation: Promise<DiagnosticsExecutable> | undefined;

  return {
    name: "diagnostics_report" as const,
    label: "Project diagnostics",
    description: "Query cached, edited-file, or project-wide diagnostic state.",
    promptSnippet: "Review cached or project-wide diagnostics.",
    renderResult: renderDiagnosticsReportResult,
    parameters: DIAGNOSTICS_REPORT_PARAMETERS,
    async execute(
      toolCallId: string,
      params: ProtocolDictionary,
      signal: AbortSignal | undefined,
      onUpdate: RuntimeValue,
      ctx: { cwd?: string; signal?: AbortSignal },
    ) {
      implementation ??= import("./diagnostics-report.ts").then((module) =>
        module.createLensDiagnosticsTool(
          cacheManager,
          getCwd,
          getLspService,
          flushPending,
          nextWriteIndex,
          captureLspStatusRepaint,
          getRuntime,
        ),
      );
      return (await implementation).execute(toolCallId, params, signal, onUpdate, ctx);
    },
  };
}
