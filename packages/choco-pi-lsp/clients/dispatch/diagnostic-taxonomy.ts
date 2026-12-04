import type { DefectClass, Diagnostic } from "./types.ts";

const SILENT_ERROR_HINTS = [
  "empty-catch",
  "no-discarded-error",
  "unchecked-throwing-call",
  "bare-except",
  "empty-rescue",
  "swallow",
  "silent",
];

const INJECTION_HINTS = [
  "sql-injection",
  "command-injection",
  "template-injection",
  "xss",
  "eval",
  "exec",
  "inner-html",
  "javascript-url",
];
const SECRET_HINTS = ["secret", "token", "password", "api-key", "hardcoded-secrets"];
const ASYNC_HINTS = ["await-in-loop", "promise", "concurrency", "async", "then-catch"];

function hasAny(haystack: string, hints: string[]): boolean {
  return hints.some((h) => haystack.includes(h));
}

const CORRECTNESS_HINTS = ["no-", "return", "constructor"];
const SAFETY_HINTS = [
  "unsafe",
  "security",
  "ssrf",
  "path-traversal",
  "deserial",
  "auth-bypass",
  "crypto",
];
const STYLE_HINTS = ["style", "format"];

const DEFECT_CLASS_BY_HINTS: ReadonlyArray<readonly [string[], DefectClass]> = [
  [SILENT_ERROR_HINTS, "silent-error"],
  [INJECTION_HINTS, "injection"],
  [SECRET_HINTS, "secrets"],
  [ASYNC_HINTS, "async-misuse"],
  [CORRECTNESS_HINTS, "correctness"],
  [SAFETY_HINTS, "safety"],
  [STYLE_HINTS, "style"],
];

export function classifyDefect(
  rule: string | undefined,
  tool: string | undefined,
  message: string | undefined,
): DefectClass {
  const text = `${rule ?? ""} ${tool ?? ""} ${message ?? ""}`.toLowerCase();
  const match = DEFECT_CLASS_BY_HINTS.find(([hints]) => hasAny(text, hints));
  return match?.[1] ?? "unknown";
}

export function classifyDiagnostic(d: Pick<Diagnostic, "rule" | "tool" | "message">): DefectClass {
  return classifyDefect(d.rule, d.tool, d.message);
}
