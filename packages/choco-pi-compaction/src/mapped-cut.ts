import type { WireMapping } from "./anthropic/capture.ts";
import type { FailureReason } from "./background/contract.ts";

type MappedCutRefusalReason = Extract<FailureReason, "no-legal-cut" | "incompatible">;

type MappedCut =
  | {
      readonly ok: true;
      readonly mapping: WireMapping;
      readonly cut: number;
      readonly prefixLength: number;
    }
  | { readonly ok: false; readonly reason: MappedCutRefusalReason; readonly code: string };

type CutSide = "prefix" | "kept";
type MessageCutClass = CutSide | "neutral" | "straddle";
type SideOf = (entryId: string) => CutSide;

function refusedCut(reason: MappedCutRefusalReason, code: string): MappedCut {
  return { ok: false, reason, code };
}

function ambiguousCutCode(mapping: WireMapping, sideOf: SideOf): string | undefined {
  for (const message of mapping.messages) {
    for (const ambiguous of message.ambiguous) {
      if (ambiguous.outOfOrder) return "ambiguous-order";
      if (new Set(ambiguous.candidates.map(sideOf)).size > 1) return "ambiguous-cut";
    }
  }
  return undefined;
}

function messageCutClass(entryIds: readonly string[], sideOf: SideOf): MessageCutClass {
  const sides = new Set(entryIds.map(sideOf));
  if (sides.size === 0) return "neutral";
  if (sides.size > 1) return "straddle";
  return sides.has("prefix") ? "prefix" : "kept";
}

function prefixPlacementCode(
  mapping: WireMapping,
  cut: number,
  prefixLength: number,
): string | undefined {
  const covered = new Set(
    mapping.messages.slice(0, prefixLength).flatMap((message) => message.entryIds),
  );
  const missing = mapping.projection
    .slice(0, cut + 1)
    .some((ref) => ref.keyed && !covered.has(ref.entryId));
  if (missing) return "prefix-gap";
  const firstVisibleKept = mapping.projection.slice(cut + 1).find((ref) => ref.visible);
  if (firstVisibleKept === undefined) return undefined;
  const placed = mapping.messages[prefixLength]?.entryIds.includes(firstVisibleKept.entryId);
  return placed ? undefined : "first-kept-unplaced";
}

export function resolveMappedCut(
  mapping: WireMapping | undefined,
  cutEntryId: string,
  itemCount: number,
): MappedCut {
  if (mapping === undefined) return refusedCut("incompatible", "unmapped-capture");
  const position = new Map(mapping.projection.map((ref, index) => [ref.entryId, index]));
  const cut = position.get(cutEntryId);
  if (cut === undefined) return refusedCut("incompatible", "cut-not-captured");
  const sideOf: SideOf = (entryId) =>
    (position.get(entryId) ?? Number.POSITIVE_INFINITY) <= cut ? "prefix" : "kept";
  const ambiguity = ambiguousCutCode(mapping, sideOf);
  if (ambiguity !== undefined) return refusedCut("incompatible", ambiguity);
  const classes = mapping.messages.map((message) => messageCutClass(message.entryIds, sideOf));
  if (classes.includes("straddle")) return refusedCut("no-legal-cut", "straddles-cut");
  const firstKeptIndex = classes.indexOf("kept");
  const prefixLength = firstKeptIndex < 0 ? itemCount : firstKeptIndex;
  if (classes.slice(prefixLength).includes("prefix")) return refusedCut("incompatible", "order");
  const placement = prefixPlacementCode(mapping, cut, prefixLength);
  if (placement !== undefined) return refusedCut("incompatible", placement);
  return { ok: true, mapping, cut, prefixLength };
}

export function unmappedPrefixKeyCount(mapping: WireMapping, prefixLength: number): number {
  return mapping.messages
    .slice(0, prefixLength)
    .reduce((total, message) => total + message.unmapped.length, 0);
}

export function preferredCut(
  mapping: WireMapping | undefined,
  firstKeptEntryId: string,
  branchEntryIds: readonly string[],
): string | undefined {
  const projection = mapping?.projection ?? [];
  const kept = projection.findIndex((ref) => ref.entryId === firstKeptEntryId);
  if (kept >= 1) return projection[kept - 1]?.entryId;
  if (kept === 0) return undefined;
  const last = projection.at(-1)?.entryId;
  if (last === undefined) return undefined;
  const lastPosition = branchEntryIds.indexOf(last);
  return lastPosition >= 0 && branchEntryIds.indexOf(firstKeptEntryId) > lastPosition
    ? last
    : undefined;
}
