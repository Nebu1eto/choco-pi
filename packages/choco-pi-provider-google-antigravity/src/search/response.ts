import { arr, bool, compile, num, obj, opt, str } from "@earendil-works/pi-schema";
import type { Static } from "@earendil-works/pi-schema";
import type { SearchResult } from "../../../choco-pi-web-search/index.ts";
import { nonEmptyText } from "../text.ts";

const WebChunkSchema = obj(
  { uri: opt(str()), title: opt(str()), domain: opt(str()), text: opt(str()) },
  { open: true },
);
const GroundingChunkSchema = obj({ web: opt(WebChunkSchema) }, { open: true });
const SegmentSchema = obj(
  { partIndex: opt(num()), startIndex: opt(num()), endIndex: opt(num()), text: opt(str()) },
  { open: true },
);
const GroundingSupportSchema = obj(
  {
    segment: opt(SegmentSchema),
    groundingChunkIndices: opt(arr(num())),
    confidenceScores: opt(arr(num())),
  },
  { open: true },
);
const GroundingMetadataSchema = obj(
  {
    webSearchQueries: opt(arr(str())),
    groundingChunks: opt(arr(GroundingChunkSchema)),
    groundingSupports: opt(arr(GroundingSupportSchema)),
  },
  { open: true },
);
const PartSchema = obj({ text: opt(str()), thought: opt(bool()) }, { open: true });
const CandidateSchema = obj(
  {
    content: opt(obj({ parts: opt(arr(PartSchema)) }, { open: true })),
    finishReason: opt(str()),
    groundingMetadata: opt(GroundingMetadataSchema),
  },
  { open: true },
);
export const GroundingResponseSchema = obj(
  {
    response: obj(
      {
        candidates: opt(arr(CandidateSchema)),
        promptFeedback: opt(obj({ blockReason: opt(str()) }, { open: true })),
        modelVersion: opt(str()),
      },
      { open: true },
    ),
    traceId: opt(str()),
  },
  { open: true },
);
export type GroundingResponse = Static<typeof GroundingResponseSchema>;
export const groundingResponseValidator = compile(GroundingResponseSchema);

export interface GroundingCitation {
  text: string;
  sources: number[];
}

export interface NormalizedGrounding {
  answer: string;
  results: SearchResult[];
  citations: GroundingCitation[];
  webSearchQueries: string[];
  finishReason: string | undefined;
  ungrounded: boolean;
}

export type GroundingFailure =
  | { kind: "blocked"; reason: string }
  | { kind: "empty"; finishReason: string | undefined };

const MAX_SNIPPET_CHARS = 300;

function httpUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? value : undefined;
  } catch {
    return undefined;
  }
}

function clip(text: string): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  return flat.length > MAX_SNIPPET_CHARS ? `${flat.slice(0, MAX_SNIPPET_CHARS - 1)}…` : flat;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

interface Insertion {
  at: number;
  marker: string;
}

function annotate(answer: string, citations: readonly GroundingCitation[]): string {
  const insertions: Insertion[] = [];
  let cursor = 0;
  for (const citation of citations) {
    let index = answer.indexOf(citation.text, cursor);
    if (index < 0) index = answer.indexOf(citation.text);
    if (index < 0) continue;
    const end = index + citation.text.length;
    cursor = end;
    insertions.push({ at: end, marker: citation.sources.map((source) => `[${source}]`).join("") });
  }
  insertions.sort((left, right) => right.at - left.at);
  let annotated = answer;
  for (const { at, marker } of insertions) {
    annotated = `${annotated.slice(0, at)}${marker}${annotated.slice(at)}`;
  }
  return annotated;
}

type GroundingCandidate = NonNullable<GroundingResponse["response"]["candidates"]>[number];
type GroundingMetadata = NonNullable<GroundingCandidate["groundingMetadata"]>;
type GroundingChunk = NonNullable<GroundingMetadata["groundingChunks"]>[number];
type GroundingSupport = NonNullable<GroundingMetadata["groundingSupports"]>[number];

interface GroundingSources {
  results: SearchResult[];
  numberByChunk: Map<number, number>;
  snippets: string[][];
}

function candidateText(candidate: GroundingCandidate): string {
  return (candidate.content?.parts ?? [])
    .filter((part) => part.thought !== true && part.text)
    .map((part) => part.text ?? "")
    .join("")
    .trim();
}

function chunkTitle(chunk: GroundingChunk, url: string): string {
  return (
    nonEmptyText(chunk.web?.title?.trim()) ?? nonEmptyText(chunk.web?.domain?.trim()) ?? hostOf(url)
  );
}

function collectSources(chunks: readonly GroundingChunk[]): GroundingSources {
  const sources: GroundingSources = { results: [], numberByChunk: new Map(), snippets: [] };
  const numberByUrl = new Map<string, number>();
  chunks.forEach((chunk, index) => {
    const url = httpUrl(chunk.web?.uri);
    if (!url) return;
    let number = numberByUrl.get(url);
    if (number === undefined) {
      sources.results.push({ title: chunkTitle(chunk, url), url, snippet: "" });
      number = sources.results.length;
      numberByUrl.set(url, number);
      sources.snippets.push(chunk.web?.text ? [chunk.web.text] : []);
    }
    sources.numberByChunk.set(index, number);
  });
  return sources;
}

function supportSourceNumbers(
  support: GroundingSupport,
  numberByChunk: ReadonlyMap<number, number>,
): number[] {
  const numbers: number[] = [];
  for (const index of support.groundingChunkIndices ?? []) {
    const number = numberByChunk.get(index);
    if (number !== undefined && !numbers.includes(number)) numbers.push(number);
  }
  return numbers;
}

function collectCitations(
  supports: readonly GroundingSupport[],
  sources: GroundingSources,
): GroundingCitation[] {
  const citations: GroundingCitation[] = [];
  for (const support of supports) {
    const segment = support.segment?.text?.trim();
    if (!segment) continue;
    const numbers = supportSourceNumbers(support, sources.numberByChunk);
    if (numbers.length === 0) continue;
    citations.push({ text: segment, sources: numbers });
    for (const number of numbers) {
      const bucket = sources.snippets[number - 1];
      if (bucket && !bucket.includes(segment)) bucket.push(segment);
    }
  }
  return citations;
}

function answerWithSources(
  text: string,
  citations: readonly GroundingCitation[],
  results: readonly SearchResult[],
): string {
  const answer = annotate(text, citations);
  if (results.length === 0) return answer;
  const sources = results.map((result, index) => `[${index + 1}] ${result.title}: ${result.url}`);
  return `${answer}\n\nSources:\n${sources.join("\n")}`.trim();
}

export function normalizeGrounding(
  value: GroundingResponse,
): NormalizedGrounding | GroundingFailure {
  const candidate = value.response.candidates?.[0];
  if (!candidate) {
    const reason = value.response.promptFeedback?.blockReason;
    return reason ? { kind: "blocked", reason } : { kind: "empty", finishReason: undefined };
  }
  const text = candidateText(candidate);
  const metadata = candidate.groundingMetadata;
  const sources = collectSources(metadata?.groundingChunks ?? []);
  const citations = collectCitations(metadata?.groundingSupports ?? [], sources);
  const { results } = sources;
  results.forEach((result, index) => {
    result.snippet = clip((sources.snippets[index] ?? []).join(" "));
  });
  if (!text && results.length === 0) {
    return { kind: "empty", finishReason: candidate.finishReason };
  }
  return {
    answer: answerWithSources(text, citations, results),
    results,
    citations,
    webSearchQueries: [...(metadata?.webSearchQueries ?? [])],
    finishReason: candidate.finishReason,
    ungrounded: metadata === undefined,
  };
}

export function isGroundingFailure(
  value: NormalizedGrounding | GroundingFailure,
): value is GroundingFailure {
  return "kind" in value;
}
