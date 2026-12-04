import type { CodeModeToolDefinition, CodeModeToolIdentity } from "./types.ts";

const DEFAULT_TOOL_NAMESPACE = "functions";
const FALLBACK_TOKEN_CASING: ReadonlyMap<string, string> = new Map([
  ["ast", "AST"],
  ["lsp", "LSP"],
  ["mcp", "MCP"],
  ["ui", "UI"],
  ["url", "URL"],
  ["api", "API"],
  ["id", "ID"],
]);

export function resolveCodeModeToolIdentity(tool: CodeModeToolDefinition): CodeModeToolIdentity {
  return tool.toolName ?? { name: tool.name };
}

export function codeModeNameForToolIdentity(identity: CodeModeToolIdentity): string {
  const namespace = identity.namespace;
  if (!namespace || namespace === DEFAULT_TOOL_NAMESPACE) return identity.name;
  return namespace.endsWith("_") || identity.name.startsWith("_")
    ? `${namespace}${identity.name}`
    : `${namespace}__${identity.name}`;
}

export function authoredToolLabel(name: string, label: string | undefined): string | undefined {
  const authored = label?.trim();
  return authored && authored !== name ? authored : undefined;
}

export function codeModeToolDisplayName(name: string, label?: string): string {
  return authoredToolLabel(name, label) ?? fallbackToolDisplayName(name);
}

function fallbackToolDisplayName(name: string): string {
  const words = name
    .split(/[_-]+/)
    .filter((word) => word.length > 0)
    .map((word) => FALLBACK_TOKEN_CASING.get(word.toLowerCase()) ?? word)
    .join(" ");
  return words ? `${words[0]!.toUpperCase()}${words.slice(1)}` : name;
}
