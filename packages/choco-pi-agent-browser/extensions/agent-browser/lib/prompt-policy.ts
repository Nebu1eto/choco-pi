import { hasRuntimeType, isRecord, isRuntimeArray } from "./parsing.ts";
import type { RuntimeValue as HostValue } from "@choco-pi/shared/runtime-values";
export interface PromptRequestedArtifact {
  kind: "recording" | "screenshot";
  path: string;
  required: boolean;
}

export interface PromptPolicy {
  allowLegacyAgentBrowserBash: boolean;
  requestedArtifacts: PromptRequestedArtifact[];
}

const BROWSER_PROMPT_PATTERNS = [
  /\b(?:agent[_ -]?browser|browser automation|eval\s+--stdin|screenshot|snapshot|tab\s+list)\b/i,
  /\b(?:react\s+(?:tree|inspect|renders|suspense)|web\s+vitals|core\s+web\s+vitals|pushstate)\b/i,
  /\b(?:live\s+docs?|online\s+research|research\s+(?:online|the\s+web)|search\s+(?:online|the\s+web)|web\s+research)\b/i,
  /\bbrowser\b.*\b(?:automation|click|fill|navigate|open|page|screenshot|site|snapshot|tab|url|visit|web(?:site| page)?)\b/i,
  /\b(?:browse|click|fill|login|navigate|open|visit)\b.*\b(?:https?:\/\/\S+|page|site|tab|url|web(?:site| page)?)\b/i,
];

const LEGACY_BASH_ALLOW_PATTERNS = [
  /\b(?:bash-oriented workflow|bash workflow)\b/i,
  /\b(?:use|via|through|with)\s+bash\b/i,
  /\bnpx\s+agent-browser\b/i,
  /\bagent-browser\s+--(?:help|version)\b/i,
  /\bdebug(?:ging)?\b.*\b(?:agent[_ -]?browser|agent_browser|browser integration)\b/i,
];

const PROMPT_ARTIFACT_PATH_PATTERN =
  /(?:^|[\s"'`(:])((?:\/[^\s"'`),;]+|[A-Za-z]:[\\/][^\s"'`),;]+|\.{1,2}[\\/][^\s"'`),;]+|[^\s"'`()[\],;:\\/]+(?:[\\/][^\s"'`()[\],;\\/]+)+|[^\s"'`()[\],;:\\/]+)\.(?:png|jpe?g|webp|gif|webm|mp4|har|pdf|trace|json))(?=[\s"'`),;.!?]|$)/gi;
const PROMPT_ARTIFACT_COLON_OUTPUT_INTENT_PATTERN =
  /\b(?:capture|create|export|generate|output|record|render|save|screenshot|start|take|write)\s+(?:(?:a|an|another|the)\s+)?(?:short\s+)?(?:(?:full[- ]page|page|screen)\s+)?(?:image|page|recordings?|screenshots?|screen|video)\s*:\s*$/i;
const PROMPT_ARTIFACT_OUTPUT_INTENT_PATTERN =
  /\b(?:capture|create|export|generate|output|record|render|save|screenshot|start|take|write)\s+(?:(?:a|an|another|the|this)\s+)?(?:short\s+)?(?:(?:full[- ]page|page|screen)\s+)?(?:image|page|recordings?|screenshots?|screen|video)\s+(?:directly\s+)?(?:\b(?:at|as|to)\b\s*[:=-]?|\bhere\b(?:\s+(?:if|when)\s+(?:recordings?\s+)?(?:(?:are|is)\s+)?available)?\s*[:=-]?)\s*$|\b(?:export|output|save|write)\s+(?:it\s+)?(?:at|as|to)\s*[:=-]?\s*$/i;
const PROMPT_ARTIFACT_UNSAFE_OUTPUT_PREFIX_PATTERN =
  /n['’]t\b|\b(?:cannot|disallowed|forbidden|maybe|needed|never|no|not|optional(?:ly)?|perhaps|prohibited|rather|refrain|unable|without)\b|\b(?:he|i|it|she|they|we|you)\s+(?:can|could|may|might)\b/i;
const PROMPT_ARTIFACT_AFFIRMATIVE_PREFIX_PATTERN =
  /^(?:(?:and(?:\s+then)?|then)(?:\s+please)?|please|you|(?:be|make)\s+sure\s+to|(?:can|could|will|would)\s+you(?:\s+please)?|(?:i|we)\s+(?:need|want)\s+you\s+to|you\s+(?:must|should))$/i;
const PROMPT_ARTIFACT_AFFIRMATIVE_LEAD_IN_PATTERN =
  /^(?:please\s+)?(?:capture|create|export|generate|output|record|render|save|screenshot|start|take|write)\b.*(?:[,\-:–—]|\b(?:and|then))\s*$/i;
const PROMPT_ARTIFACT_LIST_CONNECTOR_PATTERN =
  /^[\s"'`()[\]{},;:.*!?/&+>-]*(?:(?:and|or)[\s"'`()[\]{},;:.*!?/&+>-]*)?$/i;
const PROMPT_ARTIFACT_LIST_PREFIX_PATTERN = /^\s*(?:(?:[-*+]|\d+[.)])\s*)/;
const PROMPT_ARTIFACT_OPTIONAL_RECORDING_PATTERN =
  /\b(?:if|when)\s+(?:recordings?\s+)?(?:(?:are|is)\s+)?available\b/i;
const PROMPT_ARTIFACT_STANDALONE_OPTIONAL_RECORDING_PATTERN =
  /^\s*(?:if|when)\s+(?:recordings?\s+)?(?:(?:are|is)\s+)?available[.:;]?\s*$/i;
const PROMPT_ARTIFACT_EXPLICIT_OPTIONAL_PATTERN =
  /\b(?:optionally|if\s+(?:convenient|desired|needed|possible|you\s+can|you\s+want\s+to)|when\s+(?:convenient|desired|needed|possible)|only\s+if\s+you\s+(?:can|want\s+to))\b/i;
const PROMPT_ARTIFACT_REFERENCE_INTENT_PATTERN =
  /\btake\s+the\s+(?:image|recording|screenshot|video)\s+(?:at|from)\b/i;
const PROMPT_ARTIFACT_CLAUSE_BOUNDARY_PATTERN = /(?:[;.!?](?:\s|$)|\b(?:but|instead)\b)/i;

function getPromptArtifactKind(path: string): PromptRequestedArtifact["kind"] | undefined {
  const lowerPath = path.toLowerCase();
  if (/\.(?:webm|mp4)$/.test(lowerPath)) return "recording";
  if (/\.(?:png|jpe?g|webp|gif)$/.test(lowerPath)) return "screenshot";
  return undefined;
}

function getPromptArtifactIntentClause(context: string): string {
  return context.split(PROMPT_ARTIFACT_CLAUSE_BOUNDARY_PATTERN).at(-1) ?? context;
}

function getPromptArtifactTrailingClause(context: string): string {
  return context.split(PROMPT_ARTIFACT_CLAUSE_BOUNDARY_PATTERN)[0] ?? context;
}

function hasPromptArtifactOutputIntent(context: string): boolean {
  const clause = getPromptArtifactIntentClause(context)
    .replace(/\[[^\]\r\n]*\]\(\s*$/, "")
    .replace(/[([{"'`]+\s*$/, "");
  const intentMatch =
    PROMPT_ARTIFACT_OUTPUT_INTENT_PATTERN.exec(clause) ??
    PROMPT_ARTIFACT_COLON_OUTPUT_INTENT_PATTERN.exec(clause);
  if (!intentMatch) return false;
  const prefix = clause.slice(0, intentMatch.index ?? 0);
  const governingPrefix = prefix.split(/\b(?:before|unless|until)\b/i).at(-1) ?? prefix;
  if (PROMPT_ARTIFACT_UNSAFE_OUTPUT_PREFIX_PATTERN.test(governingPrefix)) return false;
  const normalizedPrefix = governingPrefix.trim();
  return (
    normalizedPrefix.length === 0 ||
    PROMPT_ARTIFACT_AFFIRMATIVE_PREFIX_PATTERN.test(normalizedPrefix) ||
    PROMPT_ARTIFACT_AFFIRMATIVE_LEAD_IN_PATTERN.test(governingPrefix)
  );
}

function stripPromptArtifactListPrefix(context: string): string {
  return context.replace(PROMPT_ARTIFACT_LIST_PREFIX_PATTERN, "");
}

function normalizePromptArtifactPath(path: string): string {
  return path.replace(/^[([{]+/, "");
}

function isLikelyInboundPromptArtifact(path: string): boolean {
  return /(?:^|[\\/])pi-(?:attachment|clipboard|paste|upload)-/i.test(path);
}

type PromptArtifactKind = PromptRequestedArtifact["kind"];

interface PromptPathMatch {
  end: number;
  path: string;
  start: number;
}

interface PromptListContinuation {
  kind: PromptArtifactKind;
  required: boolean;
}

interface PromptArtifactCandidate {
  continuedFromPriorLine: boolean;
  group: number;
  kind: PromptArtifactKind;
  matchIndex: number;
  path: string;
}

interface PromptLineListing {
  isPathList: boolean;
  remainder: string;
}

interface PromptLineContext extends PromptLineListing {
  line: string;
  listContinuation: PromptListContinuation | undefined;
  pathMatches: PromptPathMatch[];
  pendingRecordingAvailability: boolean;
  previousLine: string;
}

interface PromptCandidateCollection {
  candidates: PromptArtifactCandidate[];
  groupOptional: Map<number, boolean>;
  nextGroup: number;
  previousGroup: number | undefined;
  previousKind: PromptArtifactKind | undefined;
  previousPathEnd: number;
}

interface PromptPathReading {
  directIntent: boolean;
  intentContext: string;
  kind: PromptArtifactKind | undefined;
  localContext: string;
  priorLineContinuation: boolean;
  sameLineContinuation: boolean;
}

function isCodeFenceLine(line: string): boolean {
  return /^\s*(?:`{3,}|~{3,})/.test(line);
}

function findPromptArtifactPaths(line: string): PromptPathMatch[] {
  PROMPT_ARTIFACT_PATH_PATTERN.lastIndex = 0;
  const pathMatches: PromptPathMatch[] = [];
  for (const match of line.matchAll(PROMPT_ARTIFACT_PATH_PATTERN)) {
    const rawPath = match[1]?.trim();
    const path = rawPath ? normalizePromptArtifactPath(rawPath) : undefined;
    if (!path || !rawPath) continue;
    const start = (match.index ?? 0) + match[0].indexOf(rawPath) + rawPath.indexOf(path);
    pathMatches.push({ end: start + path.length, path, start });
  }
  return pathMatches;
}

function readPromptLineListing(line: string, pathMatches: PromptPathMatch[]): PromptLineListing {
  const pathlessLine = stripPromptArtifactListPrefix(
    line.replace(PROMPT_ARTIFACT_PATH_PATTERN, ""),
  );
  const remainder = pathlessLine.replace(/[\s"'`()[\],;:.*!?>-]+/g, "").toLowerCase();
  const listSyntax = pathlessLine
    .replace(PROMPT_ARTIFACT_OPTIONAL_RECORDING_PATTERN, "")
    .replace(PROMPT_ARTIFACT_EXPLICIT_OPTIONAL_PATTERN, "");
  return {
    isPathList: pathMatches.length > 0 && PROMPT_ARTIFACT_LIST_CONNECTOR_PATTERN.test(listSyntax),
    remainder,
  };
}

function getPromptArtifactIntentContext(
  context: PromptLineContext,
  matchIndex: number,
  localContext: string,
): string {
  const readsPreviousLine =
    matchIndex === 0 &&
    (context.isPathList ||
      !context.remainder ||
      ["file", "output", "path"].includes(context.remainder));
  return readsPreviousLine ? `${context.previousLine}\n${localContext}` : localContext;
}

function readPromptPath(
  context: PromptLineContext,
  collection: PromptCandidateCollection,
  matchIndex: number,
  pathMatch: PromptPathMatch,
): PromptPathReading {
  const localContext = stripPromptArtifactListPrefix(
    context.line.slice(collection.previousPathEnd, pathMatch.start),
  );
  const intentContext = getPromptArtifactIntentContext(context, matchIndex, localContext);
  const kind = getPromptArtifactKind(pathMatch.path);
  const continuesList = PROMPT_ARTIFACT_LIST_CONNECTOR_PATTERN.test(localContext);
  return {
    directIntent: hasPromptArtifactOutputIntent(intentContext),
    intentContext,
    kind,
    localContext,
    priorLineContinuation:
      matchIndex === 0 &&
      context.isPathList &&
      kind === context.listContinuation?.kind &&
      continuesList,
    sameLineContinuation:
      kind === collection.previousKind && collection.previousGroup !== undefined && continuesList,
  };
}

function assignPromptArtifactGroup(
  context: PromptLineContext,
  collection: PromptCandidateCollection,
  reading: PromptPathReading,
): number | undefined {
  if (reading.directIntent) {
    const group = collection.nextGroup++;
    collection.groupOptional.set(
      group,
      context.pendingRecordingAvailability ||
        PROMPT_ARTIFACT_OPTIONAL_RECORDING_PATTERN.test(
          getPromptArtifactIntentClause(reading.intentContext),
        ),
    );
    return group;
  }
  if (reading.sameLineContinuation) return collection.previousGroup;
  if (!reading.priorLineContinuation) return undefined;
  const group = collection.nextGroup++;
  collection.groupOptional.set(group, context.listContinuation?.required === false);
  return group;
}

function isDeclinedPromptArtifact(
  context: PromptLineContext,
  matchIndex: number,
  pathMatch: PromptPathMatch,
  reading: PromptPathReading,
): boolean {
  if (!reading.directIntent) return false;
  const intentClause = getPromptArtifactIntentClause(reading.intentContext);
  if (PROMPT_ARTIFACT_REFERENCE_INTENT_PATTERN.test(intentClause)) return true;
  const trailingContext = getPromptArtifactTrailingClause(
    context.line.slice(
      pathMatch.end,
      context.pathMatches[matchIndex + 1]?.start ?? context.line.length,
    ),
  );
  return (
    PROMPT_ARTIFACT_EXPLICIT_OPTIONAL_PATTERN.test(intentClause) ||
    PROMPT_ARTIFACT_EXPLICIT_OPTIONAL_PATTERN.test(trailingContext)
  );
}

function collectPromptPathCandidate(
  context: PromptLineContext,
  collection: PromptCandidateCollection,
  matchIndex: number,
  pathMatch: PromptPathMatch,
): void {
  const reading = readPromptPath(context, collection, matchIndex, pathMatch);
  const group = assignPromptArtifactGroup(context, collection, reading);
  const { kind } = reading;
  collection.previousPathEnd = pathMatch.end;
  if (
    !kind ||
    group === undefined ||
    isDeclinedPromptArtifact(context, matchIndex, pathMatch, reading) ||
    isLikelyInboundPromptArtifact(pathMatch.path)
  ) {
    collection.previousGroup = undefined;
    collection.previousKind = undefined;
    return;
  }
  collection.candidates.push({
    continuedFromPriorLine: reading.priorLineContinuation && !reading.directIntent,
    group,
    kind,
    matchIndex,
    path: pathMatch.path,
  });
  collection.previousGroup = group;
  collection.previousKind = kind;
}

function markTrailingOptionalRecordingGroups(
  context: PromptLineContext,
  collection: PromptCandidateCollection,
): void {
  for (const candidate of collection.candidates) {
    const match = context.pathMatches[candidate.matchIndex];
    const nextStart = context.pathMatches[candidate.matchIndex + 1]?.start ?? context.line.length;
    const trailingClause = getPromptArtifactTrailingClause(
      context.line.slice(match.end, nextStart),
    );
    if (PROMPT_ARTIFACT_OPTIONAL_RECORDING_PATTERN.test(trailingClause)) {
      collection.groupOptional.set(candidate.group, true);
    }
  }
}

function collectPromptLineCandidates(context: PromptLineContext): PromptCandidateCollection {
  const collection: PromptCandidateCollection = {
    candidates: [],
    groupOptional: new Map(),
    nextGroup: 0,
    previousGroup: undefined,
    previousKind: undefined,
    previousPathEnd: 0,
  };
  for (const [matchIndex, pathMatch] of context.pathMatches.entries()) {
    collectPromptPathCandidate(context, collection, matchIndex, pathMatch);
  }
  markTrailingOptionalRecordingGroups(context, collection);
  return collection;
}

class PromptArtifactExtractor {
  private readonly artifacts: PromptRequestedArtifact[] = [];
  private inCodeFence = false;
  private listArtifactIndexes: number[] = [];
  private listContinuation: PromptListContinuation | undefined;
  private readonly lines: string[];
  private pendingRecordingAvailability = false;
  private readonly seen = new Map<string, number>();

  constructor(prompt: string) {
    this.lines = prompt.split(/\r?\n/);
  }

  extract(): PromptRequestedArtifact[] {
    for (let lineIndex = 0; lineIndex < this.lines.length; lineIndex += 1) {
      this.readLine(lineIndex);
    }
    return this.artifacts;
  }

  private readLine(lineIndex: number): void {
    const line = this.lines[lineIndex] ?? "";
    if (isCodeFenceLine(line)) {
      this.inCodeFence = !this.inCodeFence;
      this.resetList();
      this.pendingRecordingAvailability = false;
      return;
    }
    if (this.inCodeFence) return;
    const pathMatches = findPromptArtifactPaths(line);
    if (pathMatches.length === 0 && this.readPathlessLine(line)) return;
    const pendingRecordingAvailability =
      pathMatches.length > 0 && this.pendingRecordingAvailability;
    this.pendingRecordingAvailability = false;
    const context: PromptLineContext = {
      ...readPromptLineListing(line, pathMatches),
      line,
      listContinuation: this.listContinuation,
      pathMatches,
      pendingRecordingAvailability,
      previousLine: this.lines[lineIndex - 1] ?? "",
    };
    const { candidates, groupOptional } = collectPromptLineCandidates(context);
    const lineArtifactIndexes = this.recordCandidates(candidates, groupOptional);
    this.updateListContinuation(context, candidates, lineArtifactIndexes);
  }

  private readPathlessLine(line: string): boolean {
    if (PROMPT_ARTIFACT_STANDALONE_OPTIONAL_RECORDING_PATTERN.test(line)) {
      this.markRecordingAvailabilityOptional();
      return true;
    }
    return (
      this.pendingRecordingAvailability &&
      /\brecordings?\b/i.test(line) &&
      hasPromptArtifactOutputIntent(line)
    );
  }

  private markRecordingAvailabilityOptional(): void {
    if (this.listContinuation?.kind !== "recording") {
      this.pendingRecordingAvailability = true;
      return;
    }
    for (const artifactIndex of this.listArtifactIndexes) {
      const artifact = this.artifacts[artifactIndex];
      if (artifact?.kind === "recording") artifact.required = false;
    }
    this.listContinuation = { ...this.listContinuation, required: false };
  }

  private recordCandidates(
    candidates: PromptArtifactCandidate[],
    groupOptional: Map<number, boolean>,
  ): number[] {
    return candidates.map((candidate) => {
      const required =
        candidate.kind === "screenshot" || groupOptional.get(candidate.group) !== true;
      const key = `${candidate.kind}:${candidate.path}`;
      const existingIndex = this.seen.get(key);
      if (existingIndex === undefined) {
        const artifactIndex = this.artifacts.length;
        this.seen.set(key, artifactIndex);
        this.artifacts.push({ kind: candidate.kind, path: candidate.path, required });
        return artifactIndex;
      }
      if (required) this.artifacts[existingIndex].required = true;
      return existingIndex;
    });
  }

  private updateListContinuation(
    context: PromptLineContext,
    candidates: PromptArtifactCandidate[],
    lineArtifactIndexes: number[],
  ): void {
    const lastArtifactIndex = lineArtifactIndexes.at(-1);
    const lastArtifact =
      lastArtifactIndex === undefined ? undefined : this.artifacts[lastArtifactIndex];
    const endsWithListedArtifact =
      context.isPathList && candidates.at(-1)?.matchIndex === context.pathMatches.length - 1;
    if (!endsWithListedArtifact || !lastArtifact) {
      this.resetList();
      return;
    }
    this.listContinuation = { kind: lastArtifact.kind, required: lastArtifact.required };
    if (candidates[0]?.continuedFromPriorLine) {
      this.listArtifactIndexes.push(...lineArtifactIndexes);
    } else {
      this.listArtifactIndexes = lineArtifactIndexes;
    }
  }

  private resetList(): void {
    this.listArtifactIndexes = [];
    this.listContinuation = undefined;
  }
}

function extractPromptRequestedArtifacts(prompt: string): PromptRequestedArtifact[] {
  return new PromptArtifactExtractor(prompt).extract();
}

export function buildPromptPolicy(prompt: string): PromptPolicy {
  return {
    allowLegacyAgentBrowserBash: LEGACY_BASH_ALLOW_PATTERNS.some((pattern) => pattern.test(prompt)),
    requestedArtifacts: extractPromptRequestedArtifacts(prompt),
  };
}

function getMessageText(content: HostValue): string {
  if (hasRuntimeType(content, "string")) return content;
  if (!isRuntimeArray(content)) return "";

  return content
    .map((item) => {
      if (!isRecord(item)) return "";
      return item.type === "text" && hasRuntimeType(item.text, "string") ? item.text : "";
    })
    .filter((text) => text.length > 0)
    .join("\n");
}

export function shouldAppendBrowserSystemPrompt(prompt: string): boolean {
  const normalizedPrompt = prompt.trim();
  if (normalizedPrompt.length === 0) {
    return false;
  }
  return BROWSER_PROMPT_PATTERNS.some((pattern) => pattern.test(normalizedPrompt));
}

export function getLatestUserPrompt(branch: unknown[]): string {
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const entry = branch[index];
    if (
      !hasRuntimeType(entry, "object") ||
      entry === null ||
      !("type" in entry) ||
      entry.type !== "message"
    ) {
      continue;
    }
    const message = "message" in entry ? entry.message : undefined;
    if (
      !hasRuntimeType(message, "object") ||
      message === null ||
      !("role" in message) ||
      message.role !== "user"
    ) {
      continue;
    }
    return getMessageText("content" in message ? message.content : undefined);
  }
  return "";
}
