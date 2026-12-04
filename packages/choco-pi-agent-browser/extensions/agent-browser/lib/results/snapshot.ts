import { hasRuntimeType, isRecord } from "../parsing.ts";
import type { PersistentSessionArtifactStore } from "../temp.ts";
import type { SessionArtifactManifest, ToolPresentation } from "./contracts.ts";
import {
  isHighValueControlEntry,
  selectHighValueControlEntries,
} from "./snapshot-high-value-controls.ts";
import {
  buildFallbackSnapshotOutline,
  buildRefLineOrderMap,
  buildSegmentPreview,
  buildSnapshotSegments,
  canUseStructuredSnapshotPreview,
  chooseAdditionalSegments,
  choosePrimarySegment,
  getMeaningfulSegmentLines,
  getSnapshotRolePriority,
  isChromeSectionName,
  isNoiseName,
  parseSnapshotLines,
  type SnapshotLine,
  type SnapshotPreview,
  type SnapshotSegment,
} from "./snapshot-segments.ts";
import {
  applySnapshotArtifactManifest,
  writeSnapshotSpillFile,
  type SnapshotSpillWriteResult,
} from "./snapshot-spill.ts";
import {
  enrichSnapshotRefEntries,
  getSnapshotRefEntries,
  type SnapshotRefEntry,
} from "./snapshot-refs.ts";
import { compareRefIds, countLines, truncateText } from "./text.ts";

const SNAPSHOT_INLINE_MAX_CHARS = 6_000;
const SNAPSHOT_INLINE_MAX_LINES = 80;
const SNAPSHOT_INLINE_MAX_REFS = 60;
const SNAPSHOT_PRIMARY_PREVIEW_LINES = 8;
const SNAPSHOT_SECTION_PREVIEW_LINES = 2;
const SNAPSHOT_KEY_REF_MAX_LINES = 8;
const SNAPSHOT_OTHER_REF_MAX_LINES = 4;
const SNAPSHOT_HIGH_VALUE_REF_MAX_LINES = 10;
const SNAPSHOT_ROLE_COUNT_MAX_ENTRIES = 4;
const SNAPSHOT_NAME_MAX_CHARS = 96;

interface SnapshotRoleCounts {
  [role: string]: number;
}

function getSnapshotText<Value>(data: Record<string, Value>): string | undefined {
  if (hasRuntimeType(data.snapshot, "string")) return data.snapshot;
  if (isRecord(data.snapshot) && hasRuntimeType(data.snapshot.tree, "string"))
    return data.snapshot.tree;
  return undefined;
}

function getSnapshotRefs<Value>(data: Record<string, Value>): object | undefined {
  if (isRecord(data.refs)) return data.refs;
  return isRecord(data.snapshot) && isRecord(data.snapshot.refs) ? data.snapshot.refs : undefined;
}

function getSnapshotOrigin<Value>(data: Record<string, Value>): string {
  return hasRuntimeType(data.origin, "string") ? data.origin : "(unknown origin)";
}

function getSnapshotRoleCounts(refEntries: SnapshotRefEntry[]): SnapshotRoleCounts {
  const counts: SnapshotRoleCounts = {};
  for (const entry of refEntries) {
    counts[entry.role] = (counts[entry.role] ?? 0) + 1;
  }
  return counts;
}

function formatRoleCounts(roleCounts: SnapshotRoleCounts): string | undefined {
  const entries = Object.entries(roleCounts);
  if (entries.length === 0) return undefined;

  const ordered = entries.sort((left, right) => {
    if (right[1] !== left[1]) return right[1] - left[1];
    return getSnapshotRolePriority(left[0]) - getSnapshotRolePriority(right[0]);
  });
  const visibleEntries = ordered
    .slice(0, SNAPSHOT_ROLE_COUNT_MAX_ENTRIES)
    .map(([role, count]) => `${role} ${count}`);
  const omittedEntries = Math.max(0, ordered.length - visibleEntries.length);
  if (omittedEntries > 0) {
    visibleEntries.push(`+${omittedEntries} more`);
  }
  return visibleEntries.join(", ");
}

function getRefRankBucket(
  refId: string,
  previewRefIds: Set<string>,
  focusRefIds: Set<string>,
): number {
  if (previewRefIds.has(refId)) return 0;
  return focusRefIds.has(refId) ? 1 : 2;
}

function rankRefEntries(
  refEntries: SnapshotRefEntry[],
  previewRefIds: Set<string>,
  focusRefIds: Set<string>,
  lineOrderByRef: Map<string, number>,
): SnapshotRefEntry[] {
  return [...refEntries].sort((left, right) => {
    const leftBucket = getRefRankBucket(left.id, previewRefIds, focusRefIds);
    const rightBucket = getRefRankBucket(right.id, previewRefIds, focusRefIds);
    if (leftBucket !== rightBucket) return leftBucket - rightBucket;

    const rolePriority = getSnapshotRolePriority(left.role) - getSnapshotRolePriority(right.role);
    if (rolePriority !== 0) return rolePriority;

    const leftHasName = left.name.length > 0 ? 0 : 1;
    const rightHasName = right.name.length > 0 ? 0 : 1;
    if (leftHasName !== rightHasName) return leftHasName - rightHasName;

    const leftLineOrder = lineOrderByRef.get(left.id) ?? Number.MAX_SAFE_INTEGER;
    const rightLineOrder = lineOrderByRef.get(right.id) ?? Number.MAX_SAFE_INTEGER;
    if (leftLineOrder !== rightLineOrder) return leftLineOrder - rightLineOrder;

    return compareRefIds(left.id, right.id);
  });
}

function formatCompactRef(entry: SnapshotRefEntry): string {
  const suffix =
    entry.name.length > 0 ? ` "${truncateText(entry.name, SNAPSHOT_NAME_MAX_CHARS)}"` : "";
  return `- ${entry.id} ${entry.role}${suffix}`;
}

function shouldCompactSnapshot<Value>(rawText: string, data: Record<string, Value>): boolean {
  const snapshot = getSnapshotText(data) ?? "";
  const refEntries = getSnapshotRefEntries(data);
  return (
    rawText.length > SNAPSHOT_INLINE_MAX_CHARS ||
    countLines(snapshot) > SNAPSHOT_INLINE_MAX_LINES ||
    refEntries.length > SNAPSHOT_INLINE_MAX_REFS
  );
}

export function formatSnapshotSummary<Value>(data: Record<string, Value>): string {
  const origin = hasRuntimeType(data.origin, "string") ? data.origin : "page";
  const refs = Object.keys(getSnapshotRefs(data) ?? {}).length;
  return `Snapshot: ${refs} refs on ${origin}`;
}

export function formatRawSnapshotText<Value>(data: Record<string, Value>): string {
  const origin = getSnapshotOrigin(data);
  const refs = Object.keys(getSnapshotRefs(data) ?? {}).length;
  const snapshot = getSnapshotText(data);
  if (!snapshot) {
    return `Origin: ${origin}\nRefs: ${refs}\n\n(no interactive elements)`;
  }
  return `Origin: ${origin}\nRefs: ${refs}\n\n${snapshot}`;
}

interface SnapshotSpillOutcome {
  fullOutputPath?: string;
  spill?: SnapshotSpillWriteResult;
  spillErrorText?: string;
}

async function spillSnapshot<Value>(
  data: Record<string, Value>,
  persistentArtifactStore: PersistentSessionArtifactStore | undefined,
): Promise<SnapshotSpillOutcome> {
  try {
    const spill = await writeSnapshotSpillFile(data, persistentArtifactStore);
    return { fullOutputPath: spill.path, spill };
  } catch (error) {
    return { spillErrorText: error instanceof Error ? error.message : String(error) };
  }
}

interface SectionPreview {
  preview: SnapshotPreview;
  segment: SnapshotSegment;
}

interface StructuredSnapshotSegments {
  additionalPreviews: SectionPreview[];
  additionalSegments: SnapshotSegment[];
  omittedAdditionalSectionCount: number;
  primaryPreview?: SnapshotPreview;
  primarySegment?: SnapshotSegment;
}

interface SnapshotPreviewPlan extends StructuredSnapshotSegments {
  fallbackPreview?: SnapshotPreview;
  focusRefIds: Set<string>;
  lineOrderByRef: Map<string, number>;
  previewRefIds: Set<string>;
}

const UNSTRUCTURED_SNAPSHOT_SEGMENTS: StructuredSnapshotSegments = {
  additionalPreviews: [],
  additionalSegments: [],
  omittedAdditionalSectionCount: 0,
};

function planStructuredSegments(snapshotLines: SnapshotLine[]): StructuredSnapshotSegments {
  const snapshotSegments = buildSnapshotSegments(snapshotLines);
  const primarySegment = choosePrimarySegment(snapshotSegments);
  const additionalSegments = chooseAdditionalSegments(snapshotSegments, primarySegment);
  const additionalSegmentCount = primarySegment ? Math.max(0, snapshotSegments.length - 1) : 0;
  return {
    additionalPreviews: additionalSegments
      .map((segment) => ({
        preview: buildSegmentPreview(segment, SNAPSHOT_SECTION_PREVIEW_LINES),
        segment,
      }))
      .filter(({ preview }) => preview.lines.length > 0),
    additionalSegments,
    omittedAdditionalSectionCount: Math.max(0, additionalSegmentCount - additionalSegments.length),
    primaryPreview: primarySegment
      ? buildSegmentPreview(primarySegment, SNAPSHOT_PRIMARY_PREVIEW_LINES)
      : undefined,
    primarySegment,
  };
}

function getSegmentRefIds(segment: SnapshotSegment): string[] {
  return getMeaningfulSegmentLines(segment).flatMap((line) => (line.ref ? [line.ref] : []));
}

function planSnapshotPreview(
  snapshotLines: SnapshotLine[],
  refEntries: SnapshotRefEntry[],
): SnapshotPreviewPlan {
  const useStructuredPreview = canUseStructuredSnapshotPreview(snapshotLines, refEntries);
  const structured = useStructuredPreview
    ? planStructuredSegments(snapshotLines)
    : UNSTRUCTURED_SNAPSHOT_SEGMENTS;
  const { additionalPreviews, additionalSegments, primaryPreview, primarySegment } = structured;
  const fallbackPreview =
    !primaryPreview || primaryPreview.lines.length === 0
      ? buildFallbackSnapshotOutline(snapshotLines)
      : undefined;
  const fallbackRefIds = fallbackPreview?.refIds ?? [];
  return {
    ...structured,
    fallbackPreview,
    focusRefIds: new Set<string>([
      ...(primarySegment ? getSegmentRefIds(primarySegment) : []),
      ...additionalSegments.flatMap(getSegmentRefIds),
      ...fallbackRefIds,
    ]),
    lineOrderByRef: useStructuredPreview
      ? buildRefLineOrderMap(snapshotLines)
      : new Map<string, number>(),
    previewRefIds: new Set<string>([
      ...(primaryPreview?.refIds ?? []),
      ...additionalPreviews.flatMap(({ preview }) => preview.refIds),
      ...fallbackRefIds,
    ]),
  };
}

interface SnapshotRefSelection {
  keyRefEntries: SnapshotRefEntry[];
  omittedHighValueControls: number;
  omittedNonHighlightedRefs: number;
  otherRefEntries: SnapshotRefEntry[];
  visibleHighValueControlEntries: SnapshotRefEntry[];
}

function isSignalRefName(name: string): boolean {
  return !isNoiseName(name) && !isChromeSectionName(name);
}

function isVisibleRankedRefEntry(entry: SnapshotRefEntry): boolean {
  return isSignalRefName(entry.name) && !(entry.role === "heading" && entry.name.length <= 2);
}

function selectSnapshotRefs(
  refEntries: SnapshotRefEntry[],
  plan: SnapshotPreviewPlan,
): SnapshotRefSelection {
  const visibleRankedRefEntries = rankRefEntries(
    refEntries,
    plan.previewRefIds,
    plan.focusRefIds,
    plan.lineOrderByRef,
  ).filter(isVisibleRankedRefEntry);
  const keyRefEntries = visibleRankedRefEntries.slice(0, SNAPSHOT_KEY_REF_MAX_LINES);
  const keyRefIdSet = new Set(keyRefEntries.map((entry) => entry.id));
  const otherRefEntries = visibleRankedRefEntries
    .filter((entry) => !keyRefIdSet.has(entry.id))
    .slice(0, SNAPSHOT_OTHER_REF_MAX_LINES);
  const displayedRefIdSet = new Set(
    [...keyRefEntries, ...otherRefEntries].map((entry) => entry.id),
  );
  const omittedRefEntries = visibleRankedRefEntries.filter(
    (entry) => !displayedRefIdSet.has(entry.id),
  );
  const highValueControlEntries = omittedRefEntries.filter(
    (entry) => isHighValueControlEntry(entry) && isSignalRefName(entry.name),
  );
  const visibleHighValueControlEntries = selectHighValueControlEntries(
    highValueControlEntries,
    SNAPSHOT_HIGH_VALUE_REF_MAX_LINES,
  );
  return {
    keyRefEntries,
    omittedHighValueControls: Math.max(
      0,
      highValueControlEntries.length - visibleHighValueControlEntries.length,
    ),
    omittedNonHighlightedRefs: Math.max(
      0,
      omittedRefEntries.length - highValueControlEntries.length,
    ),
    otherRefEntries,
    visibleHighValueControlEntries,
  };
}

function formatSnapshotHeaderLines(
  origin: string,
  refCount: number,
  roleCountsText: string | undefined,
): string[] {
  return [
    `Origin: ${origin}`,
    `Refs: ${refCount}`,
    ...(roleCountsText ? [`Top roles: ${roleCountsText}`] : []),
    "",
    "Compact snapshot view.",
    "Viewport note: compact snapshots are DOM/signal-prioritized, not guaranteed to start with the currently scrolled viewport; use the full raw snapshot, a screenshot, or listed high-value refs when viewport context matters.",
  ];
}

function formatFallbackOutlineLines(
  fallbackPreview: SnapshotPreview,
  fullOutputPath: string | undefined,
): string[] {
  const lines = [
    "",
    "Compact outline:",
    ...(fallbackPreview.lines.length > 0 ? fallbackPreview.lines : ["(no interactive elements)"]),
  ];
  if (fallbackPreview.omittedCount > 0) {
    const fullOutputText = fullOutputPath
      ? `full output path: ${fullOutputPath}`
      : "the full raw snapshot was omitted";
    lines.push(
      `- ... (${fallbackPreview.omittedCount} additional snapshot lines omitted; ${fullOutputText})`,
    );
  }
  return lines;
}

function formatSectionPreviewLines(preview: SnapshotPreview): string[] {
  if (preview.omittedCount <= 0) return preview.lines;
  return [...preview.lines, `- ... (${preview.omittedCount} more lines in this section)`];
}

function formatAdditionalSectionLines(plan: SnapshotPreviewPlan): string[] {
  if (plan.additionalPreviews.length === 0) return [];
  const lines = [
    "",
    "Additional sections:",
    ...plan.additionalPreviews.flatMap(({ preview }, index) => [
      ...(index > 0 ? [""] : []),
      ...formatSectionPreviewLines(preview),
    ]),
  ];
  if (plan.omittedAdditionalSectionCount > 0) {
    lines.push(`- ... (${plan.omittedAdditionalSectionCount} more sections omitted)`);
  }
  return lines;
}

function formatSnapshotPreviewLines(
  plan: SnapshotPreviewPlan,
  fullOutputPath: string | undefined,
): string[] {
  if (plan.fallbackPreview) return formatFallbackOutlineLines(plan.fallbackPreview, fullOutputPath);
  const primaryLines = plan.primaryPreview
    ? formatSectionPreviewLines(plan.primaryPreview)
    : ["(no interactive elements)"];
  return ["", "Primary content:", ...primaryLines, ...formatAdditionalSectionLines(plan)];
}

function formatSnapshotRefLines(selection: SnapshotRefSelection): string[] {
  const { keyRefEntries, otherRefEntries, visibleHighValueControlEntries } = selection;
  const lines = [
    "",
    "Key refs:",
    ...(keyRefEntries.length > 0 ? keyRefEntries.map(formatCompactRef) : ["(no refs)"]),
  ];
  if (otherRefEntries.length > 0) {
    lines.push("", "Other refs:", ...otherRefEntries.map(formatCompactRef));
  }
  if (selection.omittedNonHighlightedRefs > 0) {
    lines.push(`- ... (${selection.omittedNonHighlightedRefs} additional refs omitted)`);
  }
  if (visibleHighValueControlEntries.length === 0) return lines;
  lines.push(
    "",
    "Omitted high-value controls:",
    ...visibleHighValueControlEntries.map(formatCompactRef),
  );
  if (selection.omittedHighValueControls > 0) {
    lines.push(
      `- ... (${selection.omittedHighValueControls} additional high-value controls omitted)`,
    );
  }
  return lines;
}

function formatFullSnapshotLocation(spillOutcome: SnapshotSpillOutcome): string {
  if (spillOutcome.fullOutputPath) return `Full raw snapshot path: ${spillOutcome.fullOutputPath}`;
  return `Full raw snapshot unavailable: ${spillOutcome.spillErrorText ?? "temp spill file could not be created."}`;
}

interface SnapshotPreviewSectionDetails {
  linesShown: number;
  omittedLines: number;
  role: string;
  title: string;
}

function buildPreviewSectionDetails(plan: SnapshotPreviewPlan): SnapshotPreviewSectionDetails[] {
  const primarySections = plan.primarySegment
    ? [
        {
          linesShown: plan.primaryPreview?.lines.length ?? 0,
          omittedLines: plan.primaryPreview?.omittedCount ?? 0,
          role: plan.primarySegment.root.role,
          title: plan.primarySegment.root.name,
        },
      ]
    : [];
  return [
    ...primarySections,
    ...plan.additionalPreviews.map(({ preview, segment }) => ({
      linesShown: preview.lines.length,
      omittedLines: preview.omittedCount,
      role: segment.root.role,
      title: segment.root.name,
    })),
  ];
}

export async function buildSnapshotPresentation<Value>(
  data: Record<string, Value>,
  persistentArtifactStore?: PersistentSessionArtifactStore,
  artifactManifest?: SessionArtifactManifest,
): Promise<ToolPresentation> {
  const summary = formatSnapshotSummary(data);
  const rawText = formatRawSnapshotText(data);
  if (!shouldCompactSnapshot(rawText, data)) {
    return {
      content: [{ type: "text", text: rawText }],
      data,
      summary,
    };
  }

  const spillOutcome = await spillSnapshot(data, persistentArtifactStore);
  const { fullOutputPath, spill, spillErrorText } = spillOutcome;
  const snapshot = getSnapshotText(data) ?? "(no interactive elements)";
  const snapshotLines = parseSnapshotLines(snapshot);
  const refEntries = enrichSnapshotRefEntries(getSnapshotRefEntries(data), snapshotLines);
  const roleCounts = getSnapshotRoleCounts(refEntries);
  const plan = planSnapshotPreview(snapshotLines, refEntries);
  const refSelection = selectSnapshotRefs(refEntries, plan);
  const origin = getSnapshotOrigin(data);
  const lines = [
    ...formatSnapshotHeaderLines(origin, refEntries.length, formatRoleCounts(roleCounts)),
    ...formatSnapshotPreviewLines(plan, fullOutputPath),
    ...formatSnapshotRefLines(refSelection),
    "",
    formatFullSnapshotLocation(spillOutcome),
  ];
  const manifestFields = applySnapshotArtifactManifest({
    baseManifest: artifactManifest,
    command: "snapshot",
    fullOutputPath,
    spill,
  });
  if (manifestFields.artifactRetentionSummary) {
    lines.push("", manifestFields.artifactRetentionSummary);
  }

  return {
    ...manifestFields,
    content: [{ type: "text", text: lines.join("\n") }],
    data: {
      compacted: true,
      fullOutputPath,
      origin,
      previewMode: plan.fallbackPreview ? "outline" : "structured",
      viewportOrdering: "dom-signal-prioritized",
      spillError: spillErrorText,
      previewRefIds: [...plan.previewRefIds],
      highValueControlRefIds: refSelection.visibleHighValueControlEntries.map((entry) => entry.id),
      additionalSectionsOmitted: plan.omittedAdditionalSectionCount,
      previewSections: buildPreviewSectionDetails(plan),
      refCount: refEntries.length,
      roleCounts,
      snapshotLineCount: countLines(snapshot),
      structuredPreviewUsed: !plan.fallbackPreview,
    },
    fullOutputPath,
    summary: `${summary} (compact)`,
  };
}
