import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { retireInlineBlockerAndResyncGuardAsync } from "../clients/git-guard.ts";
import { wrapToolForCompactLine } from "../clients/tool-render.ts";
import { flushDebouncedToolResults } from "../clients/runtime-tool-result.ts";
import { createAstGrepDumpTool } from "../tools/ast-dump.ts";
import { createActivateToolsTool, type ActivatableToolInfo } from "../tools/activate-tools.ts";
import { createLensDiagnosticsTool } from "../tools/diagnostics-report-registration.ts";
import { createLensDiagnosticMarkTool } from "../tools/diagnostic-mark.ts";
import { createAstGrepReplaceTool } from "../tools/ast-grep-replace.ts";
import { createAstGrepSearchTool } from "../tools/ast-grep-search.ts";
import { createAstGrepOutlineTool } from "../tools/ast-grep-outline.ts";
import { createLspDiagnosticsTool } from "../tools/lsp-diagnostics.ts";
import { createLspNavigationTool } from "../tools/lsp-navigation.ts";
import {
  createModuleReportTool,
  createReadEnclosingTool,
  createReadSymbolTool,
} from "../tools/module-report.ts";
import { createProjectReportTool } from "../tools/project-report.ts";
import { createSymbolSearchTool } from "../tools/symbol-search.ts";
import { recordToolSetMutation, supportsDeferredTools } from "../clients/tool-set-policy.ts";
import type { ExtensionActivation } from "./activation.ts";
import { runInSessionOf } from "./session-scope.ts";
import { dbg } from "./shared.ts";
import { readObjectProperty } from "../clients/runtime-guards.ts";

export interface LazyToolRegistration {
  readonly LAZY_TOOL_CATALOG: ActivatableToolInfo[];
  readonly rememberedLazyTools: Set<string>;
}

function registrationOf<TParams extends ToolDefinition["parameters"], TDetails>(
  tool: ToolDefinition<TParams, TDetails>,
) {
  return {
    tool,
    register: (pi: ExtensionActivation["pi"], compact: boolean) => {
      pi.registerTool(compact ? wrapToolForCompactLine(tool) : tool);
    },
  };
}

function createAlwaysActiveTools(activation: ExtensionActivation) {
  const { runtime, cacheManager, getLensFlag, captureLspStatusRepaint } = activation;
  const recordSymbolRead: Parameters<typeof createReadSymbolTool>[1] = (filePath, symbol) =>
    runtime.readGuard.recordSymbolReadAsync(
      filePath,
      symbol,
      runtime.turnIndex,
      runtime.peekWriteIndex(),
    );
  return [
    registrationOf(
      createLensDiagnosticsTool(
        cacheManager,
        () => runtime.projectRoot,
        undefined,
        () => flushDebouncedToolResults(runtime.turnSessionId),
        () => runtime.nextWriteIndex(),
        captureLspStatusRepaint,
        () => runtime,
      ),
    ),
    registrationOf(
      createLspDiagnosticsTool(
        () => runtime.nextWriteIndex(),
        async ({ filePath, writeIndex, coveredSources, cwd }) => {
          const retired = await retireInlineBlockerAndResyncGuardAsync({
            runtime,
            cacheManager,
            cwd,
            filePath,
            writeIndex,
            coveredSources,
            lensGuardEnabled: getLensFlag("lens-guard") === true,
          });
          if (!retired) return;
          dbg(
            `inline_blocker: retired for ${filePath} — lsp_diagnostics confirmed clean (writeIndex ${writeIndex ?? "none"}, covered ${coveredSources.join(",") || "none"})`,
          );
        },
        (name: string) => getLensFlag(name),
      ),
    ),
    registrationOf(createSymbolSearchTool(() => runtime.projectRoot)),
    registrationOf(createProjectReportTool(() => runtime.projectRoot)),
    registrationOf(createModuleReportTool(() => runtime.projectRoot)),
    registrationOf(createReadSymbolTool(() => runtime.projectRoot, recordSymbolRead)),
    registrationOf(createReadEnclosingTool(() => runtime.projectRoot, recordSymbolRead)),
  ];
}

function createLazyTools(activation: ExtensionActivation) {
  const { runtime, astGrepClient, cacheManager, getLensFlag } = activation;
  return [
    registrationOf(createAstGrepSearchTool(astGrepClient)),
    registrationOf(createAstGrepReplaceTool(astGrepClient)),
    registrationOf(createAstGrepOutlineTool(astGrepClient)),
    registrationOf(createAstGrepDumpTool(astGrepClient)),
    registrationOf(
      createLspNavigationTool((name, cwd) => getLensFlag(name, cwd), {
        runtime,
        cacheManager,
        readGuard: runtime.readGuard,
        dbg,
      }),
    ),
    registrationOf(
      createLensDiagnosticMarkTool(
        () => runtime.projectRoot,
        () => ({
          model: runtime.telemetryModelId,
          provider: runtime.telemetryProviderId,
        }),
      ),
    ),
  ];
}

function lazyToolCatalog(): ActivatableToolInfo[] {
  return [
    {
      name: "ast_grep_search",
      summary: "AST-aware structural code search across ~40 languages (ast-grep patterns).",
    },
    {
      name: "ast_grep_replace",
      summary: "AST-aware structural code rewrite/refactor (ast-grep patterns).",
    },
    {
      name: "ast_grep_outline",
      summary:
        "Syntax-only file/dir structure (symbols/imports/exports/members) via ast-grep outline — no index/LSP.",
    },
    {
      name: "ast_grep_dump",
      summary: "Dump the tree-sitter AST for a source snippet to discover node kinds/field names.",
    },
    {
      name: "lsp_navigation",
      summary:
        "IDE-style LSP navigation: definition, references, implementation, rename, call hierarchy.",
    },
    {
      name: "diagnostic_mark",
      summary:
        "Record a disposition for a diagnostic: false-positive / suppress (inline ignore comment) / defer (this session) / flagged (to fix).",
    },
  ];
}

function createActivationTool(
  activation: ExtensionActivation,
  catalog: ActivatableToolInfo[],
  rememberedLazyTools: Set<string>,
) {
  return createActivateToolsTool(activation.pi, catalog, {
    onActivated: (names) => {
      for (const name of names) rememberedLazyTools.add(name);
    },
    deferredToolSupport: (ctx) => {
      try {
        return supportsDeferredTools(readObjectProperty(ctx, "model"));
      } catch {
        return false;
      }
    },
    onMutation: recordToolSetMutation,
  });
}

type SessionBoundTool = Parameters<ExtensionActivation["codeExplorationGate"]["instrument"]>[0];

function runInCallerSession(runtime: ExtensionActivation["runtime"], tool: SessionBoundTool): void {
  const execute = tool.execute.bind(tool);
  Object.defineProperty(tool, "execute", {
    value: (...args: never[]) => runInSessionOf(runtime, args[4], () => execute(...args)),
    configurable: true,
    enumerable: true,
    writable: true,
  });
}

export function registerTools(activation: ExtensionActivation): LazyToolRegistration {
  const { pi, codeExplorationGate: gate, getLensFlag, runtime } = activation;
  const alwaysActiveTools = createAlwaysActiveTools(activation);
  const lazyTools = createLazyTools(activation);
  const LAZY_TOOL_CATALOG = lazyToolCatalog();
  const rememberedLazyTools = new Set<string>();
  const activateToolsTool = createActivationTool(
    activation,
    LAZY_TOOL_CATALOG,
    rememberedLazyTools,
  );

  const compactToolLineEnabled = getLensFlag("lens-compact-tool-line") === true;
  for (const { tool } of [...alwaysActiveTools, ...lazyTools]) {
    gate.instrument(tool);
    runInCallerSession(runtime, tool);
  }
  const registrations = [...alwaysActiveTools, registrationOf(activateToolsTool), ...lazyTools];
  for (const { register } of registrations) {
    try {
      register(pi, compactToolLineEnabled);
    } catch {}
  }

  return { LAZY_TOOL_CATALOG, rememberedLazyTools };
}
