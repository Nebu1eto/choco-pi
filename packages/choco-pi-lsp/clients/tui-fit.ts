import { truncateToWidth } from "./deps/pi-tui.ts";
import { isRuntimeFunction, isRuntimeString } from "../tools/runtime-values.ts";
import type { LspBoundaryValue } from "./runtime-guards.ts";

interface ELLIPSISKINDValues extends Record<string, number> {}
const ELLIPSIS_KIND: ELLIPSISKINDValues = { "…": 0, "...": 1, "": 2 };
let truncateIsNative: boolean | null = null;

export function _resetTruncateProbeForTests(): void {
  truncateIsNative = null;
}

export function fitLine(s: string, maxWidth: number, ellipsis = "..."): string {
  const w = Math.max(0, maxWidth);
  if (truncateIsNative === true) return truncateNative(s, w, ellipsis);
  if (truncateIsNative === false) return truncateToWidth(s, w, ellipsis);
  try {
    const out = truncateToWidth(s, w, ellipsis);
    truncateIsNative = false;
    return out;
  } catch {
    truncateIsNative = true;
    return truncateNative(s, w, ellipsis);
  }
}

function truncateNative(s: string, width: number, ellipsis: string): string {
  const truncate: LspBoundaryValue = truncateToWidth;
  if (!isRuntimeFunction(truncate)) return s;
  const out = truncate(s, width, ELLIPSIS_KIND[ellipsis] ?? 1, false, 8);
  return isRuntimeString(out) ? out : s;
}

export function fitLines(lines: string[], width: number): string[] {
  if (!Number.isFinite(width) || width <= 0) return lines;
  return lines.map((line) => fitLine(line, width));
}
