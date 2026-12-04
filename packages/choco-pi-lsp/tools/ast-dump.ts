import type { ProtocolDictionary } from "./runtime-values.ts";
import type { RuntimeValue } from "./runtime-values.ts";
import { isRuntimeString } from "./runtime-values.ts";
import { bool, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { hostParams } from "./schema-bridge.ts";
import type { AstGrepClient } from "../clients/ast-grep-client.ts";
import { compactRenderResult } from "./render-compact.ts";
import { LANGUAGES } from "./shared.ts";

const AST_DUMP_PARAMETERS = hostParams(
  obj({
    source: str({
      description: "Source code snippet to parse and dump",
    }),
    lang: oneOf(LANGUAGES, {
      description: "Target language",
    }),
    include_anonymous: opt(
      bool({
        description: "Show anonymous punctuation/CST nodes too (default false)",
      }),
    ),
  }),
);

interface AstDumpDetails {
  lang: string;
  includeAnonymous: boolean;
}

function astDumpError(text: string, details: AstDumpDetails) {
  return {
    content: [{ type: "text" as const, text }],
    isError: true,
    details,
  };
}

async function dumpRequestedAst(
  astGrepClient: AstGrepClient,
  source: string,
  details: AstDumpDetails,
  signal: AbortSignal,
) {
  if (!source.trim()) return astDumpError("source is required", details);
  if (signal.aborted) return astDumpError("Error: operation aborted", details);
  if (!(await astGrepClient.ensureAvailable())) {
    return astDumpError("ast-grep CLI not found. Install: npm i -D @ast-grep/cli", details);
  }
  if (signal.aborted) return astDumpError("Error: operation aborted", details);
  const result = await astGrepClient.dumpAst(source, details.lang, {
    includeAnonymous: details.includeAnonymous,
  });
  if (result.error) return astDumpError(`Error: ${result.error}`, details);
  return {
    content: [{ type: "text" as const, text: result.output ?? "" }],
    details,
  };
}

async function executeAstDump(
  astGrepClient: AstGrepClient,
  params: ProtocolDictionary,
  signal: AbortSignal,
) {
  const source = isRuntimeString(params.source) ? params.source : "";
  const lang = isRuntimeString(params.lang) ? params.lang.replace(/^"|"$/g, "") : "";
  const details: AstDumpDetails = { lang, includeAnonymous: params.include_anonymous === true };
  try {
    return await dumpRequestedAst(astGrepClient, source, details, signal);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return astDumpError(`Error: ${message}`, details);
  }
}

function createAstDumpToolWithName(astGrepClient: AstGrepClient, name: "ast_grep_dump") {
  return {
    name,
    label: "Dump AST",
    description:
      "Dump the tree-sitter AST for a source snippet using ast-grep CLI. Use when ast_grep_search returns zero matches and you need exact node kinds, field names, or nesting. Named nodes only by default; include_anonymous=true shows punctuation/CST nodes too.",
    promptSnippet: "Inspect AST node kinds before writing ast-grep patterns",
    renderResult: compactRenderResult<{ lang?: string }>(
      ({ details, args, isError, lineCount, text }) => {
        const lang = details?.lang ?? (isRuntimeString(args.lang) ? args.lang : "");
        if (isError) {
          return `${name} ${lang} — ${text.split("\n")[0] ?? "error"}`.trim();
        }
        return `${name} ${lang} — ${lineCount} AST nodes`.replace(/\s+/g, " ");
      },
    ),
    parameters: AST_DUMP_PARAMETERS,
    execute(
      _toolCallId: string,
      params: ProtocolDictionary,
      _signal: AbortSignal,
      _onUpdate: RuntimeValue,
    ) {
      return executeAstDump(astGrepClient, params, _signal);
    },
  };
}

export function createAstGrepDumpTool(astGrepClient: AstGrepClient) {
  return createAstDumpToolWithName(astGrepClient, "ast_grep_dump");
}
