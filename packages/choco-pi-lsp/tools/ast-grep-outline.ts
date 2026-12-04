import { nonEmptyOr } from "./shared.ts";
import { includePropertiesWhen } from "../clients/optional-properties.ts";
import type { RuntimeValue } from "./runtime-values.ts";
import { isRuntimeString } from "./runtime-values.ts";
import * as path from "node:path";
import type {
  AstGrepClient,
  AstGrepOutlineFile,
  AstGrepOutlineItem,
} from "../clients/ast-grep-client.ts";
import { arr, bool, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { hostParams } from "./schema-bridge.ts";
import { compactRenderResult } from "./render-compact.ts";
import { LANGUAGES } from "./shared.ts";

const MAX_FILES = 50;
const MAX_ITEMS_PER_FILE = 200;

type OutlineEntry = Omit<AstGrepOutlineItem, "members"> & {
  read: { path: string; offset: number; limit: number };
  members?: OutlineEntry[];
};

function withReadHandles(filePath: string, item: AstGrepOutlineItem): OutlineEntry {
  const { members, ...rest } = item;
  const offset = item.range.start.line + 1;
  const limit = Math.max(1, item.range.end.line - item.range.start.line + 1);
  const entry: OutlineEntry = {
    ...rest,
    read: { path: filePath, offset, limit },
  };
  if (members) {
    entry.members = members.map((member) => withReadHandles(filePath, member));
  }
  return entry;
}

function errorResult(text: string) {
  return {
    content: [{ type: "text" as const, text }],
    isError: true,
    details: {},
  };
}

interface AstGrepOutlineParams {
  paths?: string[];
  lang?: string;
  items?: string;
  view?: string;
  type?: string[];
  match?: string;
  pub_members?: boolean;
  globs?: string[];
}

const AST_GREP_OUTLINE_DESCRIPTION =
  "Syntax-only code structure (symbols, imports, exports, and members) via " +
  "`ast-grep outline`. Fast, local, no index/LSP/cross-file semantics — useful " +
  "for languages or structures where choco-pi-lsp's own extractor is weak, or for a " +
  "raw second opinion.\n\n" +
  "Prefer module_report for choco-pi-lsp-aware navigation (who-uses-this, " +
  "complexity/fanout, recommended_reads, blast radius, callback handles). Use " +
  "ast_grep_outline when you want the syntax tree's own view of a file or a " +
  "whole directory.\n\n" +
  "Returns JSON: per file, `items[]` with name/symbolType/signature/range, " +
  "`isExported`/`isImport`, nested `members[]` (with `isPublic`), and ready " +
  "`read` args on every entry. NOTE: structure only — an outline is NOT a read " +
  "of a symbol's body (use read_symbol/read_enclosing for that).";

const AST_GREP_OUTLINE_PARAMETERS = hostParams(
  obj({
    paths: arr(str(), {
      minItems: 1,
      maxItems: 100,
      description: "Files or directories to outline (workspace-relative or absolute).",
    }),
    lang: opt(
      oneOf(LANGUAGES, {
        description:
          "Restrict to one language. Required for stdin; for paths, ast-grep infers per file when omitted.",
      }),
    ),
    items: opt(
      oneOf(["auto", "structure", "exports", "imports", "all"], {
        description:
          "Which top-level items to include. auto = `structure` for a file, `exports` for a directory (default).",
      }),
    ),
    view: opt(
      oneOf(["auto", "names", "signatures", "digest", "expanded"], {
        description:
          "Text presentation level for the underlying outline; `expanded` shows members.",
      }),
    ),
    type: opt(
      arr(str(), {
        description: 'Keep only these symbol types, e.g. ["class","function"].',
      }),
    ),
    match: opt(
      str({
        description: "Keep only top-level items whose name matches this regex.",
      }),
    ),
    pub_members: opt(
      bool({
        description: "Show only public members in member views.",
      }),
    ),
    globs: opt(
      arr(str(), {
        description: 'Include/exclude file globs for directory input, e.g. ["*.ts","!**/dist/**"].',
      }),
    ),
  }),
);

const renderAstGrepOutlineResult = compactRenderResult<{
  files?: number;
  items?: number;
  truncatedFiles?: boolean;
}>(({ details, isError, text }) => {
  if (isError) {
    return `ast_grep_outline — ${text.split("\n")[0] ?? "error"}`;
  }
  const files = details?.files ?? 0;
  const items = details?.items ?? 0;
  const trunc = details?.truncatedFiles ? " (truncated)" : "";
  return `ast_grep_outline — ${items} symbols across ${files} file${files === 1 ? "" : "s"}${trunc}`;
});

type OutlineRun =
  | { thrown: true; text: string }
  | { thrown: false; result: { output?: AstGrepOutlineFile[]; error?: string } };

function outlineFiles(files: AstGrepOutlineFile[]) {
  return files.map((file) => ({
    path: file.path,
    language: file.language,
    items: file.items.slice(0, MAX_ITEMS_PER_FILE).map((item) => withReadHandles(file.path, item)),
    ...includePropertiesWhen(file.items.length > MAX_ITEMS_PER_FILE, () => ({
      truncated_items: file.items.length - MAX_ITEMS_PER_FILE,
    })),
  }));
}

async function runAstGrepOutline(
  astGrepClient: AstGrepClient,
  absPaths: string[],
  params: AstGrepOutlineParams,
): Promise<OutlineRun> {
  try {
    const result = await astGrepClient.outline(absPaths, {
      lang: params.lang,
      items: params.items,
      view: params.view,
      types: params.type,
      match: params.match,
      pubMembers: params.pub_members,
      globs: params.globs,
    });
    return { thrown: false, result };
  } catch (err) {
    return { thrown: true, text: `Error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function outlineResult(output: AstGrepOutlineFile[] | undefined) {
  const files = (output ?? []).slice(0, MAX_FILES);
  const truncatedFiles = (output?.length ?? 0) > MAX_FILES;
  const outline = outlineFiles(files);
  const totalItems = files.reduce((n, f) => n + f.items.length, 0);
  if (outline.length === 0) {
    return {
      content: [
        {
          type: "text" as const,
          text: "No outline items found (syntax-only — try module_report, or check lang/paths).",
        },
      ],
      details: { files: 0, items: 0 },
    };
  }
  return {
    content: [{ type: "text" as const, text: JSON.stringify({ outline }) }],
    details: {
      files: outline.length,
      items: totalItems,
      syntaxOnly: true,
      ...includePropertiesWhen(truncatedFiles, () => ({ truncatedFiles: true })),
    },
  };
}

async function executeAstGrepOutline(
  astGrepClient: AstGrepClient,
  params: AstGrepOutlineParams,
  cwd: string,
) {
  const rawPaths = (params.paths ?? []).filter(
    (p): p is string => isRuntimeString(p) && p.trim().length > 0,
  );
  if (rawPaths.length === 0) return errorResult("paths is required");
  const absPaths = rawPaths.map((p) => (path.isAbsolute(p) ? p : path.resolve(cwd, p)));

  if (!(await astGrepClient.ensureAvailable())) {
    return errorResult("ast-grep CLI not found. Install: npm i -D @ast-grep/cli");
  }

  const run = await runAstGrepOutline(astGrepClient, absPaths, params);
  if (run.thrown) return errorResult(run.text);
  if (run.result.error) return errorResult(`Error: ${run.result.error}`);
  return outlineResult(run.result.output);
}

export function createAstGrepOutlineTool(astGrepClient: AstGrepClient) {
  return {
    name: "ast_grep_outline" as const,
    label: "Outline code structure",
    description: AST_GREP_OUTLINE_DESCRIPTION,
    promptSnippet: "Inspect a syntax-only ast-grep code outline.",
    renderResult: renderAstGrepOutlineResult,
    parameters: AST_GREP_OUTLINE_PARAMETERS,
    execute(
      _toolCallId: string,
      params: AstGrepOutlineParams,
      _signal: AbortSignal | undefined,
      _onUpdate: RuntimeValue,
      ctx: { cwd?: string },
    ) {
      return executeAstGrepOutline(astGrepClient, params, nonEmptyOr(ctx.cwd, "."));
    },
  };
}
