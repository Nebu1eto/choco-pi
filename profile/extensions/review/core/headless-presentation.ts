import { isSensitiveFile } from "../../lib/changes/sensitive.ts";
import type { DiffAssessment } from "./heuristics.ts";
import type { DiffFile, DiffModel, ReviewRecord, ReviewTarget } from "./types.ts";

export const MAX_HEADLESS_REVIEW_FILES = 50;
export const MAX_HEADLESS_DIFF_UNIT_BYTES = 32 * 1024;
export const MAX_HEADLESS_PRESENTATION_BYTES = 256 * 1024;
export const MAX_HEADLESS_RISKS = 100;
export const MAX_HEADLESS_SAVED_REVIEWS = 50;

const MAX_PATH_BYTES = 4 * 1024;
const MAX_LABEL_BYTES = 8 * 1024;
const MAX_RENDER_LINES = 4_000;
export const TRUNCATION_INDICATOR = "\n…[truncated]";
const encoder = new TextEncoder();

type TruncatedText = { text: string; truncated: boolean };

export type HeadlessReviewLocation = { path: string; line: number; column?: number };
export type HeadlessReviewDiffUnit = {
  path: string;
  oldText: string;
  newText: string;
  truncated?: boolean;
};
export type HeadlessReviewUnifiedDiff = {
  path: string;
  diff: string;
  chars: number;
  truncated?: boolean;
};
export type HeadlessReviewFormat = "plain" | "markdown";
export type HeadlessReviewPresentation = {
  title: string;
  summary: string;
  locations: HeadlessReviewLocation[];
  diffUnits: HeadlessReviewDiffUnit[];
  risks: string[];
  savedReviews: string[];
  limitations: string[];
  truncated: boolean;
  unifiedDiffs?: HeadlessReviewUnifiedDiff[];
};

export type HeadlessReviewPresentationInput = {
  target: ReviewTarget;
  model: DiffModel;
  assessments: DiffAssessment;
  savedReviews: readonly ReviewRecord[];
  format?: HeadlessReviewFormat;
};

function bytes(value: string): number {
  return encoder.encode(value).byteLength;
}

function truncateText(value: string, limit: number): TruncatedText {
  if (bytes(value) <= limit) return { text: value, truncated: false };
  const indicatorBytes = bytes(TRUNCATION_INDICATOR);
  const contentLimit = Math.max(0, limit - indicatorBytes);
  let text = "";
  let used = 0;
  for (const character of value) {
    const characterBytes = bytes(character);
    if (used + characterBytes > contentLimit) break;
    text += character;
    used += characterBytes;
  }
  return { text: `${text}${TRUNCATION_INDICATOR}`, truncated: true };
}

export function describeReviewTarget(target: ReviewTarget): string {
  switch (target.kind) {
    case "session":
      return `session ${target.sessionId}`;
    case "session-turn":
      return `session ${target.sessionId}, turn ${target.turnIndex}`;
    case "branch":
      if (target.target !== undefined) return `${target.base}…${target.target}`;
      return target.base === "HEAD"
        ? "uncommitted changes (HEAD → working tree)"
        : `${target.base} → working tree`;
    case "pr":
      return `pull request #${target.number}`;
    default:
      throw new Error("Unsupported review target.");
  }
}

function firstChangedLine(file: DiffFile): number {
  const hunk = file.hunks[0];
  if (!hunk) return 1;
  if (hunk.newLines > 0 && hunk.newStart > 0) return hunk.newStart;
  if (hunk.oldLines > 0 && hunk.oldStart > 0) return hunk.oldStart;
  return 1;
}

function reconstructSide(
  file: DiffFile,
  side: "old" | "new",
): { text: string; truncated: boolean } {
  const lines: string[] = [];
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (side === "old" ? line.kind !== "add" : line.kind !== "del") lines.push(line.text);
    }
  }
  const text = lines.length === 0 ? "" : `${lines.join("\n")}\n`;
  return truncateText(text, MAX_HEADLESS_DIFF_UNIT_BYTES);
}

const LINE_PREFIX = { context: " ", add: "+", del: "-" } as const;

function unifiedDiff(file: DiffFile): TruncatedText & { chars: number } {
  const kept: string[] = [];
  let used = 0;
  let chars = 0;
  let lineCount = 0;
  let truncated = false;
  for (const hunk of file.hunks) {
    const lines = [
      hunk.header,
      ...hunk.lines.map((line) => `${LINE_PREFIX[line.kind]}${line.text}`),
    ];
    for (const line of lines) {
      chars += line.length;
      lineCount += 1;
      if (truncated) continue;
      const size = bytes(line) + 1;
      if (used + size > MAX_HEADLESS_DIFF_UNIT_BYTES) {
        truncated = true;
        continue;
      }
      kept.push(line);
      used += size;
    }
  }
  return { text: kept.join("\n"), truncated, chars: chars + Math.max(0, lineCount - 1) };
}

function renderRisk(path: string, score: number, reasons: readonly string[]): string {
  return `${path} — risk ${score}: ${reasons.join("; ")}`;
}

type ReadLimitations = { lines: string[]; truncated: boolean };

function readLimitations(model: DiffModel): ReadLimitations {
  const notices = model.notices ?? [];
  let truncated = notices.length > MAX_HEADLESS_REVIEW_FILES;
  const lines = notices.slice(0, MAX_HEADLESS_REVIEW_FILES).map((notice) => {
    const bounded = truncateText(`${notice.path}: ${notice.message}`, MAX_LABEL_BYTES);
    truncated ||= bounded.truncated;
    return bounded.text;
  });
  if (notices.length > MAX_HEADLESS_REVIEW_FILES) {
    lines.push(
      `${notices.length - MAX_HEADLESS_REVIEW_FILES} more files were not shown by read limits.`,
    );
  }
  const omitted = model.omittedFiles ?? 0;
  if (omitted > 0) {
    lines.push(
      `${omitted} more changed file${omitted === 1 ? " was" : "s were"} not listed: over the review's file limit.`,
    );
  }
  return { lines, truncated };
}

function renderSavedReview(record: ReviewRecord): string {
  const reviewed = record.cursor.reviewedHunkIds.length;
  const comments = record.comments.length;
  return `${describeReviewTarget(record.target)} — ${reviewed} reviewed, ${comments} comment${comments === 1 ? "" : "s"}${record.verdict ? `, verdict ${record.verdict}` : ""} — updated ${record.updatedAt}`;
}

function isHiddenInModel(model: DiffModel, file: DiffFile): boolean {
  return isSensitiveFile(file) || (model.hidden?.includes(file.path) ?? false);
}

function hiddenName(file: DiffFile): string {
  return file.oldPath !== undefined && file.oldPath !== file.path
    ? `${file.oldPath} → ${file.path}`
    : file.path;
}

function hiddenLimitation(
  paths: readonly string[],
): { line: string; truncated: boolean } | undefined {
  if (paths.length === 0) return undefined;
  const shown = paths.slice(0, MAX_HEADLESS_REVIEW_FILES);
  const rest = paths.length - shown.length;
  const bounded = truncateText(
    `Sensitive files listed by name only; their contents were not shown: ${shown.join(", ")}${rest > 0 ? ` and ${rest} more` : ""}.`,
    MAX_LABEL_BYTES,
  );
  return { line: bounded.text, truncated: bounded.truncated };
}

type TrimmableSection = { remaining: () => number; dropLast: () => number };

type TrimmableList = HeadlessReviewPresentation[
  | "diffUnits"
  | "savedReviews"
  | "risks"
  | "locations"];

function trimmableSection(items: TrimmableList): TrimmableSection {
  const sizes = items.map((item) => bytes(JSON.stringify(item)));
  return {
    remaining: () => items.length,
    dropLast: () => {
      const separatorBytes = items.length > 1 ? 1 : 0;
      items.pop();
      return (sizes.pop() ?? 0) + separatorBytes;
    },
  };
}

function clearUnifiedDiffs(
  presentation: HeadlessReviewPresentation,
  serializedBytes: number,
): number {
  let remaining = serializedBytes;
  const unified = presentation.unifiedDiffs ?? [];
  for (let index = unified.length - 1; index >= 0; index -= 1) {
    if (remaining <= MAX_HEADLESS_PRESENTATION_BYTES) return remaining;
    const unit = unified[index];
    if (unit === undefined || unit.diff === "") continue;
    const before = bytes(JSON.stringify(unit));
    unit.diff = "";
    unit.truncated = true;
    remaining -= before - bytes(JSON.stringify(unit));
  }
  return remaining;
}

function enforceTotalBound(presentation: HeadlessReviewPresentation): void {
  let serializedBytes = bytes(JSON.stringify(presentation));
  if (serializedBytes <= MAX_HEADLESS_PRESENTATION_BYTES) return;

  if (!presentation.truncated) {
    presentation.truncated = true;
    serializedBytes += bytes("true") - bytes("false");
  }
  const diffUnits = trimmableSection(presentation.diffUnits);
  serializedBytes = clearUnifiedDiffs(presentation, serializedBytes);
  if (serializedBytes <= MAX_HEADLESS_PRESENTATION_BYTES) return;
  const sections = [
    diffUnits,
    trimmableSection(presentation.savedReviews),
    trimmableSection(presentation.risks),
    trimmableSection(presentation.locations),
  ];
  while (serializedBytes > MAX_HEADLESS_PRESENTATION_BYTES) {
    const section = sections.find((candidate) => candidate.remaining() > 0);
    if (!section) break;
    serializedBytes -= section.dropLast();
  }
}

type BoundedLabels = { items: string[]; truncated: boolean };

type FileUnits = {
  locations: HeadlessReviewLocation[];
  diffUnits: HeadlessReviewDiffUnit[];
  unifiedDiffs: HeadlessReviewUnifiedDiff[];
  truncated: boolean;
};

type ReviewFile = HeadlessReviewPresentationInput["model"]["files"][number];

function boundedLabels(labels: readonly string[], overflow: boolean): BoundedLabels {
  let truncated = overflow;
  const items = labels.map((label) => {
    const bounded = truncateText(label, MAX_LABEL_BYTES);
    truncated ||= bounded.truncated;
    return bounded.text;
  });
  return { items, truncated };
}

function addMarkdownUnit(units: FileUnits, file: ReviewFile, path: TruncatedText): void {
  const diff = unifiedDiff(file);
  const unitTruncated = diff.truncated || path.truncated;
  units.truncated ||= unitTruncated;
  const unit: HeadlessReviewUnifiedDiff = { path: path.text, diff: diff.text, chars: diff.chars };
  if (unitTruncated) unit.truncated = true;
  units.unifiedDiffs.push(unit);
}

function addSideBySideUnit(units: FileUnits, file: ReviewFile, path: TruncatedText): void {
  const oldSide = reconstructSide(file, "old");
  const newSide = reconstructSide(file, "new");
  const unitTruncated = oldSide.truncated || newSide.truncated || path.truncated;
  units.truncated ||= unitTruncated;
  const unit: HeadlessReviewDiffUnit = {
    path: path.text,
    oldText: oldSide.text,
    newText: newSide.text,
  };
  if (unitTruncated) unit.truncated = true;
  units.diffUnits.push(unit);
}

function collectFileUnits(input: HeadlessReviewPresentationInput): FileUnits {
  const units: FileUnits = {
    locations: [],
    diffUnits: [],
    unifiedDiffs: [],
    truncated: input.model.files.length > MAX_HEADLESS_REVIEW_FILES,
  };
  for (const file of input.model.files.slice(0, MAX_HEADLESS_REVIEW_FILES)) {
    if (isHiddenInModel(input.model, file)) continue;
    const boundedPath = truncateText(file.path, MAX_PATH_BYTES);
    units.truncated ||= boundedPath.truncated;
    units.locations.push({ path: boundedPath.text, line: firstChangedLine(file) });
    if (input.format === "markdown") addMarkdownUnit(units, file, boundedPath);
    else addSideBySideUnit(units, file, boundedPath);
  }
  return units;
}

function reviewSummary(input: HeadlessReviewPresentationInput): string {
  const { files } = input.model;
  const additions = files.reduce((total, file) => total + file.additions, 0);
  const deletions = files.reduce((total, file) => total + file.deletions, 0);
  const hunks = files.reduce((total, file) => total + file.hunks.length, 0);
  const riskyFiles = input.assessments.files.filter((file) => file.riskScore > 0);
  const riskFindings = riskyFiles.reduce((total, file) => total + file.reasons.length, 0);
  return `${files.length} files, ${hunks} hunks, ${additions} insertions, ${deletions} deletions; ${riskyFiles.length} risky files, ${riskFindings} risk findings`;
}

function boundedRisks(input: HeadlessReviewPresentationInput): BoundedLabels {
  const renderedRisks = input.assessments.files
    .filter((file) => file.riskScore > 0)
    .flatMap((file) =>
      file.reasons.length === 0 ? [] : [renderRisk(file.path, file.riskScore, file.reasons)],
    );
  return boundedLabels(
    renderedRisks.slice(0, MAX_HEADLESS_RISKS),
    renderedRisks.length > MAX_HEADLESS_RISKS,
  );
}

function boundedSavedReviews(input: HeadlessReviewPresentationInput): BoundedLabels {
  const orderedReviews = [...input.savedReviews].sort(
    (left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt),
  );
  return boundedLabels(
    orderedReviews.slice(0, MAX_HEADLESS_SAVED_REVIEWS).map(renderSavedReview),
    orderedReviews.length > MAX_HEADLESS_SAVED_REVIEWS,
  );
}

export function createHeadlessReviewPresentation(
  input: HeadlessReviewPresentationInput,
): HeadlessReviewPresentation {
  const units = collectFileUnits(input);
  const risks = boundedRisks(input);
  const savedReviews = boundedSavedReviews(input);
  const title = truncateText(`Review: ${describeReviewTarget(input.target)}`, MAX_LABEL_BYTES);
  const limits = readLimitations(input.model);
  const hidden = hiddenLimitation(
    input.model.files.filter((file) => isHiddenInModel(input.model, file)).map(hiddenName),
  );
  const truncated =
    units.truncated ||
    risks.truncated ||
    savedReviews.truncated ||
    title.truncated ||
    limits.truncated ||
    (hidden?.truncated ?? false);
  const presentation: HeadlessReviewPresentation = {
    title: title.text,
    summary: reviewSummary(input),
    locations: units.locations,
    diffUnits: units.diffUnits,
    risks: risks.items,
    savedReviews: savedReviews.items,
    limitations: [
      "This headless review is read-only. Comment editing, approve/reject decisions, and pull-request submission remain TUI-only in this phase.",
      ...limits.lines,
      ...(hidden ? [hidden.line] : []),
    ],
    truncated,
  };
  if (input.format === "markdown") presentation.unifiedDiffs = units.unifiedDiffs;
  enforceTotalBound(presentation);
  return presentation;
}
export function renderHeadlessReview(presentation: HeadlessReviewPresentation): string[] {
  const lines = [presentation.title, presentation.summary];
  if (presentation.truncated) lines.push("Output was truncated by headless review bounds.");
  lines.push("", "Limitations:", ...presentation.limitations);
  lines.push("", "Changed locations:");
  for (const location of presentation.locations) lines.push(`- ${location.path}:${location.line}`);
  lines.push("", "Diff units:");
  for (const unit of presentation.diffUnits) {
    lines.push(`--- ${unit.path} (old)${unit.truncated ? " [truncated]" : ""}`);
    lines.push(...unit.oldText.split("\n"));
    lines.push(`+++ ${unit.path} (new)${unit.truncated ? " [truncated]" : ""}`);
    lines.push(...unit.newText.split("\n"));
  }
  lines.push(
    "",
    "Risks:",
    ...(presentation.risks.length > 0 ? presentation.risks : ["None detected."]),
  );
  lines.push(
    "",
    "Saved reviews:",
    ...(presentation.savedReviews.length > 0 ? presentation.savedReviews : ["None."]),
  );

  const rendered: string[] = [];
  let used = 0;
  let clipped = false;
  const renderedIndicator = "…[rendered output truncated by headless review bounds]";
  const contentByteLimit = MAX_HEADLESS_PRESENTATION_BYTES - bytes(renderedIndicator) - 1;
  for (const line of lines) {
    const lineBytes = bytes(line) + 1;
    if (rendered.length >= MAX_RENDER_LINES - 1 || used + lineBytes > contentByteLimit) {
      clipped = true;
      break;
    }
    rendered.push(line);
    used += lineBytes;
  }
  if (clipped) rendered.push(renderedIndicator);
  return rendered;
}
