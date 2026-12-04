import type { RuntimeValue } from "./runtime-values.ts";
import { isRuntimeFunction, isRuntimeNumber } from "./runtime-values.ts";
import { readObjectProperty } from "../clients/runtime-guards.ts";

export type ToolUpdate = (update: {
  content: Array<{ type: "text"; text: string }>;
  details?: unknown;
}) => void;

export function scanningSummaryLine(details: RuntimeValue, text: string): string | null {
  if (readObjectProperty(details, "phase") !== "scanning") return null;
  const completed = readObjectProperty(details, "completed");
  const total = readObjectProperty(details, "total");
  const completedCount = isRuntimeNumber(completed) ? completed : 0;
  const totalCount = isRuntimeNumber(total) ? total : 0;
  return text || `Scanning… ${completedCount}/${totalCount}`;
}

export function renderScanProgress(
  completed: number,
  total: number,
  label = "Scanning project diagnostics",
): string {
  const pct = total > 0 ? Math.min(100, Math.round((completed / total) * 100)) : 0;
  const width = 20;
  const filled = Math.round((pct / 100) * width);
  const bar = "█".repeat(filled) + "░".repeat(Math.max(0, width - filled));
  return `${label}… [${bar}] ${completed}/${total} (${pct}%)`;
}

export function makeProgressReporter(
  onUpdate: RuntimeValue,
  label?: string,
  throttleMs = 250,
): ((completed: number, total: number) => void) | undefined {
  const emit = onUpdate;
  if (!isRuntimeFunction(emit)) return undefined;
  let lastEmit = 0;
  return (completed: number, total: number) => {
    const now = Date.now();
    if (completed < total && now - lastEmit < throttleMs) return;
    lastEmit = now;
    emit({
      content: [{ type: "text", text: renderScanProgress(completed, total, label) }],
      details: { phase: "scanning", completed, total },
    });
  };
}
