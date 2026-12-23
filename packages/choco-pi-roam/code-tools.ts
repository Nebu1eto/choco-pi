import { agentTool, arr, int, obj, oneOf, opt, str } from "@earendil-works/pi-roam/v1";
import { answered, defineTool } from "@earendil-works/pi-roam/v1/worker/harness";
import type { ConversationId } from "@earendil-works/pi-roam/v1/worker";
import type { Context } from "@earendil-works/pi-roam/v1";
import type { ToolArguments } from "./tool-host-client.ts";
import { ChocoToolsKind } from "./tools-contract.ts";

export type CallTool = (
  tool: string,
  input: ToolArguments,
  conversation: ConversationId,
  context: Context,
) => Promise<string>;

const toolName = (verb: string): string => agentTool(ChocoToolsKind.name, verb);
const Text = obj({ text: str() });
const Path = str({ min: 1, max: 4_096 });
const Name = str({ min: 1, max: 500 });
const Pattern = str({ min: 1, max: 10_000 });
const Paths = arr(Path, { max: 100 });

function syntaxTools(call: CallTool) {
  return [
    defineTool({
      name: toolName("symbol-search"),
      description:
        "Finds the files that define or use an identifier, best first. Use it before grep for code.",
      parameters: obj({
        query: Name,
        paths: opt(Paths),
        lang: opt(Name),
        limit: opt(int({ min: 1, max: 100 })),
      }),
      structuredOutputSchema: Text,
      replay: "safe",
      execute: async (input, api, context) =>
        answered({ text: await call("symbol_search", input, api.conversationId, context) }),
    }),
    defineTool({
      name: toolName("ast-grep-search"),
      description:
        "Finds code by syntax. `pattern` is complete code with $NAME for one node and $$$NAME for any number, such as `console.log($$$ARGS)`; `lang` such as typescript, tsx, python, go, rust.",
      parameters: obj({
        pattern: Pattern,
        lang: Name,
        paths: opt(Paths),
        max_matches: opt(int({ min: 1, max: 200 })),
      }),
      structuredOutputSchema: Text,
      replay: "safe",
      execute: async (input, api, context) =>
        answered({ text: await call("ast_grep_search", input, api.conversationId, context) }),
    }),
    defineTool({
      name: toolName("ast-grep-outline"),
      description:
        "Lists the symbols, imports and exports of files or folders, with their lines. Use it before you read a long file.",
      parameters: obj({ paths: Paths, match: opt(Name) }),
      structuredOutputSchema: Text,
      replay: "safe",
      execute: async (input, api, context) =>
        answered({ text: await call("ast_grep_outline", input, api.conversationId, context) }),
    }),
    defineTool({
      name: toolName("read-symbol"),
      description: "Reads the source of one named function, class or member of a file.",
      parameters: obj({ path: Path, symbol: Name }),
      structuredOutputSchema: Text,
      replay: "safe",
      execute: async (input, api, context) =>
        answered({ text: await call("read_symbol", input, api.conversationId, context) }),
    }),
    defineTool({
      name: toolName("read-enclosing"),
      description: "Reads the smallest symbol around a line of a file.",
      parameters: obj({ path: Path, line: int({ min: 1 }) }),
      structuredOutputSchema: Text,
      replay: "safe",
      execute: async (input, api, context) =>
        answered({ text: await call("read_enclosing", input, api.conversationId, context) }),
    }),
  ];
}

function projectTools(call: CallTool) {
  return [
    defineTool({
      name: toolName("module-report"),
      description:
        "Summarizes a file: its symbols, what uses it, and what a change to it can break.",
      parameters: obj({ path: Path, view: opt(oneOf("summary", "default", "compact")) }),
      structuredOutputSchema: Text,
      replay: "safe",
      execute: async (input, api, context) =>
        answered({ text: await call("module_report", input, api.conversationId, context) }),
    }),
    defineTool({
      name: toolName("lsp-navigation"),
      description:
        "Asks the language server: definition, references, implementation and hover take path, line and symbol; document_symbol takes path; find_symbol and workspace_symbol take query. Needs a project choco-pi trusts.",
      parameters: obj({
        operation: oneOf(
          "definition",
          "type_definition",
          "references",
          "implementation",
          "hover",
          "document_symbol",
          "find_symbol",
          "workspace_symbol",
        ),
        path: opt(Path),
        line: opt(int({ min: 1 })),
        symbol: opt(Name),
        query: opt(Name),
      }),
      structuredOutputSchema: Text,
      replay: "safe",
      execute: async (input, api, context) =>
        answered({ text: await call("lsp_navigation", input, api.conversationId, context) }),
    }),
    defineTool({
      name: toolName("lsp-diagnostics"),
      description:
        "Lists the language server's errors and warnings for files or folders. Needs a project choco-pi trusts.",
      parameters: obj({ paths: Paths, severity: opt(oneOf("error", "warning", "all")) }),
      structuredOutputSchema: Text,
      replay: "safe",
      execute: async (input, api, context) =>
        answered({ text: await call("lsp_diagnostics", input, api.conversationId, context) }),
    }),
  ];
}

export function codeTools(call: CallTool) {
  return [...syntaxTools(call), ...projectTools(call)];
}
