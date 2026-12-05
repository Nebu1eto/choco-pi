import {
  demotePastEofDiagnostics,
  demotePastEofDiagnosticsAsync,
  resyncDocumentOnPastEof,
  type LineCountCache,
} from "./diagnostic-line-freshness.ts";
import type { InlineBlockerRecord, RuntimeCoordinator } from "./runtime-coordinator.ts";

export interface BlockerPastEofCounts {
  total: number;
  checked: number;
  demoted: number;
  healed: number;
}

export interface BlockerPastEofOptions {
  lineCountCache?: LineCountCache;
  resync?: (filePath: string) => void;
}

function emptyCounts(): BlockerPastEofCounts {
  return { total: 0, checked: 0, demoted: 0, healed: 0 };
}

function pastEofProbes(entry: InlineBlockerRecord) {
  if (!entry.lines || entry.lines.length === 0) return undefined;
  if (entry.stale && entry.staleReason !== "past-eof") return undefined;
  return entry.lines.map((line) => ({
    line,
    stale: entry.stale,
    staleReason: entry.staleReason,
  }));
}

function recordTransition(
  runtime: RuntimeCoordinator,
  counts: BlockerPastEofCounts,
  filePath: string,
  isPastEof: boolean,
): void {
  if (!runtime.setInlineBlockerPastEofStale(filePath, isPastEof)) return;
  if (isPastEof) counts.demoted += 1;
  else counts.healed += 1;
}

export async function sweepInlineBlockerPastEofAsync(
  runtime: RuntimeCoordinator,
  cwd: string,
  isCurrent: () => boolean,
  options?: BlockerPastEofOptions,
): Promise<BlockerPastEofCounts> {
  const counts = emptyCounts();
  const resync = options?.resync ?? resyncDocumentOnPastEof;
  let entries: InlineBlockerRecord[];
  try {
    entries = await runtime.getInlineBlockersSnapshotAsync();
  } catch {
    return counts;
  }
  counts.total = entries.length;
  for (const entry of entries) {
    if (!isCurrent()) return counts;
    const probes = pastEofProbes(entry);
    if (!probes) continue;
    counts.checked += 1;
    try {
      const { diagnostics } = await demotePastEofDiagnosticsAsync({
        store: "inline-blocker",
        cwd,
        filePath: entry.filePath,
        diagnostics: probes,
        lineCountCache: options?.lineCountCache,
        resync,
      });
      if (!isCurrent()) return counts;
      recordTransition(
        runtime,
        counts,
        entry.filePath,
        diagnostics.some((d) => d.stale),
      );
    } catch {}
  }
  return counts;
}

export function sweepInlineBlockerPastEof(
  runtime: RuntimeCoordinator,
  cwd: string,
  options?: BlockerPastEofOptions,
): BlockerPastEofCounts {
  const counts = emptyCounts();
  const resync = options?.resync ?? resyncDocumentOnPastEof;

  let entries: InlineBlockerRecord[];
  try {
    entries = runtime.getInlineBlockersSnapshot();
  } catch {
    return counts;
  }
  counts.total = entries.length;

  for (const entry of entries) {
    try {
      const probes = pastEofProbes(entry);
      if (!probes) continue;
      counts.checked += 1;
      const { diagnostics } = demotePastEofDiagnostics({
        store: "inline-blocker",
        cwd,
        filePath: entry.filePath,
        diagnostics: probes,
        lineCountCache: options?.lineCountCache,
        resync,
      });
      recordTransition(
        runtime,
        counts,
        entry.filePath,
        diagnostics.some((d) => d.stale),
      );
    } catch {}
  }
  return counts;
}
