import type { Diagnostic } from "../types.ts";

interface EmojiMap {
  [semantic: string]: string;
}

export const EMOJI: EmojiMap = {
  blocking: "🔴",
  warning: "🟡",
  fixed: "✅",
  info: "ℹ️",
  silent: "📊",
  none: "",
};

export function blockerSource(d: Diagnostic): string {
  return d.tool?.trim() || "unknown";
}

export function blockerSources(diagnostics: readonly Diagnostic[]): string[] {
  return [...new Set(diagnostics.map(blockerSource))];
}

export function formatDiagnostic(d: Diagnostic): string {
  const line = d.line ? `L${d.line}: ` : "";
  const indented = d.message.split("\n").join("\n  ");
  const fix = d.fixSuggestion ? `\n    💡 Fix: ${d.fixSuggestion}` : "";
  return `  ${line}${indented}${fix}`;
}

export function formatDiagnostics(
  diagnostics: Diagnostic[],
  semantic: string,
  maxDisplay = 10,
): string {
  if (diagnostics.length === 0) return "";

  const emoji = EMOJI[semantic] ?? EMOJI.warning;
  let output = "";

  if (semantic === "blocking") {
    output += `\n${emoji} STOP — ${diagnostics.length} issue(s) must be fixed:\n`;
  } else if (semantic === "warning") {
    output += `\n${emoji} ${diagnostics.length} warning(s):\n`;
  } else if (semantic === "fixed") {
    output += `\n${emoji} Auto-fixed ${diagnostics.length} issue(s):\n`;
  }

  for (const d of diagnostics.slice(0, maxDisplay)) {
    output += `${formatDiagnostic(d)}\n`;
  }

  if (diagnostics.length > maxDisplay) {
    output += `  ... and ${diagnostics.length - maxDisplay} more\n`;
  }

  return output;
}
