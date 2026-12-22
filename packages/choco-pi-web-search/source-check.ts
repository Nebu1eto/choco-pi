import { createHash } from "node:crypto";
import { arr, bool, compile, lit, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { generateId, getMemoryResult, storeResult, type ResultStore } from "./storage.ts";
import type { SearchResult } from "./search-types.ts";
import type { ExtractedContent } from "./extract.ts";
import { nonEmptyString } from "./value-guards.ts";

export type SourceQuality =
  | "official_docs"
  | "vendor_docs"
  | "repo_issue"
  | "blog"
  | "forum"
  | "news"
  | "unknown";
export type ClaimStatus = "supported" | "contradicted" | "unclear" | "missing-evidence";
export type RecencyFilter = "day" | "week" | "month" | "year";

export interface ResearchSource {
  rank: number;
  url: string;
  title: string;
  snippet?: string;
  fetch_timestamp?: number;
  content_hash?: string;
  quality: SourceQuality;
  fetched?: boolean;
  fetch_error?: string;
}

export interface ResearchPassage {
  passage_id: string;
  source_url: string;
  source_rank: number;
  text: string;
  extraction_span?: { start: number; end: number };
  content_hash?: string;
}

export interface ClaimAssessment {
  claim: string;
  status: ClaimStatus;
  supporting_passages: string[];
  contradicting_passages: string[];
  rationale: string;
  confidence: number;
}

export interface ResearchArtifact {
  id: string;
  type: "research";
  timestamp: number;
  query: string;
  sources: ResearchSource[];
  passages: ResearchPassage[];
  claims?: ClaimAssessment[];
  provider?: string;
  backend?: string;
  warnings?: string[];
  summary?: string;
  content_hash?: string;
  filters?: { recency?: RecencyFilter; domain_include?: string[]; domain_exclude?: string[] };
  errors?: Array<{ query: string; error: string }>;
}

const OFFICIAL_DOCS_HOSTS = /^(developers\.|docs\.|learn\.|reference\.)|\.github\.io$/i;
const OFFICIAL_DOCS_PATHS = /\/(docs?|reference)(\/|\b)/i;
const VENDOR_DOCS_PATHS = /\/(documentation|docs?)\//i;
const REPO_ISSUE_PATHS = /\/(issues|pull|pulls)\//i;
const BLOG_HOSTS = /(medium\.com|substack\.com|dev\.to|hashnode\.)/i;
const BLOG_PATHS = /\/blogs?\//i;
const FORUM_HOSTS = /(stackoverflow\.com|serverfault\.com|superuser\.com|discourse\.|community\.)/i;
const FORUM_PATHS = /\/(forum|forums|threads)\//i;
const NEWS_HOSTS =
  /(reuters\.com|bloomberg\.com|techcrunch\.com|theverge\.com|arstechnica\.com|wired\.com|cnet\.com|zdnet\.com)/i;
const NEWS_PATHS = /\/news(\/|$)/i;

export function classifySource(url: string): SourceQuality {
  let host = "";
  let path = "";
  try {
    const parsed = new URL(url);
    host = parsed.hostname;
    path = parsed.pathname;
  } catch {
    return "unknown";
  }
  if (REPO_ISSUE_PATHS.test(path)) return "repo_issue";
  if (OFFICIAL_DOCS_HOSTS.test(host) || OFFICIAL_DOCS_PATHS.test(path)) return "official_docs";
  if (VENDOR_DOCS_PATHS.test(path)) return "vendor_docs";
  if (NEWS_HOSTS.test(host) || NEWS_PATHS.test(path)) return "news";
  if (FORUM_HOSTS.test(host) || FORUM_PATHS.test(path)) return "forum";
  if (BLOG_HOSTS.test(host) || BLOG_PATHS.test(path)) return "blog";
  return "unknown";
}

export function hashContent(text: string): string {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

interface Span {
  text: string;
  start: number;
  end: number;
}

function tokenize(value: string): string[] {
  return [
    ...new Set(
      value
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((term) => term.length > 3),
    ),
  ];
}

function extractRelevantSpans(content: string, hint: string): Span[] {
  const sentences: Span[] = [];
  const sentencePattern = /[^.!?]+(?:[.!?]+(?=\s|$)|$)/g;
  for (const match of content.matchAll(sentencePattern)) {
    const raw = match[0];
    const text = raw.trim();
    if (text.length > 0 && text.length <= 400) {
      const start = (match.index ?? 0) + raw.indexOf(text);
      sentences.push({ text, start, end: start + text.length });
    }
  }
  const terms = tokenize(hint);
  if (terms.length === 0) return [];
  return sentences
    .map((sentence, index) => ({
      sentence,
      index,
      score: terms.filter((term) => sentence.text.toLowerCase().includes(term)).length,
    }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, 3)
    .map(({ sentence }) => sentence);
}

function passageId(sourceRank: number, index: number): string {
  return `p-${sourceRank}-${index}`;
}

export function buildPassages(
  sources: ResearchSource[],
  fetched: ExtractedContent[] = [],
  hint = "",
): ResearchPassage[] {
  const passages: ResearchPassage[] = [];
  const fetchedByUrl = new Map(fetched.map((item) => [item.url, item]));
  for (const source of sources) {
    if (source.snippet) {
      passages.push({
        passage_id: passageId(source.rank, 0),
        source_url: source.url,
        source_rank: source.rank,
        text: source.snippet,
        content_hash: hashContent(source.snippet),
      });
    }
    const page = fetchedByUrl.get(source.url);
    if (page && !page.error && page.content) {
      const passageHint = nonEmptyString(source.snippet?.trim()) ?? hint;
      for (const [index, span] of extractRelevantSpans(page.content, passageHint).entries()) {
        passages.push({
          passage_id: passageId(source.rank, index + 1),
          source_url: source.url,
          source_rank: source.rank,
          text: span.text,
          extraction_span: { start: span.start, end: span.end },
          content_hash: hashContent(span.text),
        });
      }
    }
  }
  return passages;
}

const CONTRADICTION_MARKERS = [
  "not true",
  "false",
  "incorrect",
  "debunked",
  "retracted",
  "no longer",
  "never",
  "denied",
  "contrary",
  "misleading",
];
const SUPPORT_MARKERS = [
  "yes",
  "true",
  "correct",
  "confirmed",
  "according to",
  "shows that",
  "demonstrates",
  "reported",
  "verified",
  "established",
];

function containsPhrase(value: string, phrase: string): boolean {
  const escaped = phrase
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("\\s+");
  return new RegExp(`(?:^|[^a-z0-9])${escaped}(?=$|[^a-z0-9])`, "i").test(value);
}

function markerIsNegated(value: string, marker: string): boolean {
  const escaped = marker
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("\\s+");
  const markerPattern = new RegExp(`(?:^|[^a-z0-9])${escaped}(?=$|[^a-z0-9])`, "i");
  const match = markerPattern.exec(value);
  if (match?.index === undefined) return false;
  const matchedMarker = match[0].replace(/^[^a-z0-9]+/i, "");
  const beforeMarker = value.slice(0, match.index + match[0].length - matchedMarker.length);
  return /(?:^|[^a-z0-9])(?:not|no|never|without)\s+$/i.test(beforeMarker);
}

function hasPolarityMarker(value: string, markers: string[], allowNegated = false): boolean {
  return markers.some(
    (marker) => containsPhrase(value, marker) && (allowNegated || !markerIsNegated(value, marker)),
  );
}

export function assessClaim(claim: string, passages: ResearchPassage[]): ClaimAssessment {
  const terms = tokenize(claim);
  if (terms.length === 0 || passages.length === 0) {
    return {
      claim,
      status: "missing-evidence",
      supporting_passages: [],
      contradicting_passages: [],
      rationale: "No passages available that discuss the claim's terms.",
      confidence: 0.2,
    };
  }
  const supporting: string[] = [];
  const contradicting: string[] = [];
  for (const passage of passages) {
    const lower = passage.text.toLowerCase();
    const overlap = terms.filter((term) => containsPhrase(lower, term)).length;
    if (overlap < Math.max(2, Math.ceil(terms.length / 4))) continue;
    const contra = hasPolarityMarker(lower, CONTRADICTION_MARKERS);
    const support = hasPolarityMarker(lower, SUPPORT_MARKERS);
    if (contra && !support) contradicting.push(passage.passage_id);
    else if (support && !contra) supporting.push(passage.passage_id);
  }
  if (contradicting.length > 0 && supporting.length === 0) {
    return {
      claim,
      status: "contradicted",
      supporting_passages: [],
      contradicting_passages: contradicting,
      rationale: `${contradicting.length} passage(s) contradict the claim; none support it.`,
      confidence: Math.min(0.85, 0.5 + contradicting.length * 0.1),
    };
  }
  if (supporting.length > 0 && contradicting.length === 0) {
    return {
      claim,
      status: "supported",
      supporting_passages: supporting,
      contradicting_passages: [],
      rationale: `${supporting.length} passage(s) support the claim; none contradict it.`,
      confidence: Math.min(0.85, 0.5 + supporting.length * 0.1),
    };
  }
  if (supporting.length > 0 || contradicting.length > 0) {
    return {
      claim,
      status: "unclear",
      supporting_passages: supporting,
      contradicting_passages: contradicting,
      rationale: `${supporting.length} supporting and ${contradicting.length} contradicting passage(s); evidence is mixed.`,
      confidence: 0.4,
    };
  }
  return {
    claim,
    status: "unclear",
    supporting_passages: [],
    contradicting_passages: [],
    rationale:
      "Passages mention the claim's terms but contain no clear support or contradiction markers.",
    confidence: 0.3,
  };
}

interface RankedSearchResult extends SearchResult {
  rank?: number;
}

export interface BuildArtifactInput {
  query: string;
  provider?: string;
  backend?: string;
  warnings?: string[];
  summary?: string;
  results: RankedSearchResult[];
  fetched?: ExtractedContent[];
  recency?: RecencyFilter;
  domainFilter?: string[];
}

function researchSource(
  result: RankedSearchResult,
  index: number,
  page: ExtractedContent | undefined,
): ResearchSource {
  const source: ResearchSource = {
    rank: result.rank ?? index + 1,
    url: result.url,
    title: result.title,
    snippet: result.snippet,
    quality: classifySource(result.url),
    fetched: Boolean(page && !page.error),
  };
  if (!page) return source;
  source.fetch_timestamp = Date.now();
  if (page.error) source.fetch_error = page.error;
  else source.content_hash = hashContent(page.content);
  return source;
}

function uniqueResearchSources(input: BuildArtifactInput): ResearchSource[] {
  const fetchedByUrl = new Map((input.fetched ?? []).map((page) => [page.url, page]));
  const seen = new Set<string>();
  const sources: ResearchSource[] = [];
  for (const [index, result] of input.results.entries()) {
    if (seen.has(result.url)) continue;
    seen.add(result.url);
    sources.push(researchSource(result, index, fetchedByUrl.get(result.url)));
  }
  return sources;
}

function researchFilters(input: BuildArtifactInput): NonNullable<ResearchArtifact["filters"]> {
  const filters = input.domainFilter ?? [];
  const filtersValue: NonNullable<ResearchArtifact["filters"]> = {
    domain_include: filters.filter((domain) => !domain.startsWith("-")),
    domain_exclude: filters
      .filter((domain) => domain.startsWith("-"))
      .map((domain) => domain.slice(1)),
  };
  if (input.recency !== undefined) filtersValue.recency = input.recency;
  return filtersValue;
}

function applyArtifactAttribution(artifact: ResearchArtifact, input: BuildArtifactInput): void {
  if (input.provider !== undefined) artifact.provider = input.provider;
  if (input.backend !== undefined) artifact.backend = input.backend;
  if (input.warnings?.length) artifact.warnings = [...input.warnings];
  if (input.summary !== undefined) artifact.summary = input.summary;
}

export function buildResearchArtifact(input: BuildArtifactInput): ResearchArtifact {
  const sources = uniqueResearchSources(input);
  const passages = buildPassages(sources, input.fetched, input.query);
  const artifact: ResearchArtifact = {
    id: generateId(),
    type: "research",
    timestamp: Date.now(),
    query: input.query,
    sources,
    passages,
    filters: researchFilters(input),
  };
  applyArtifactAttribution(artifact, input);
  if (passages.length > 0)
    artifact.content_hash = hashContent(passages.map((passage) => passage.text).join("\n"));
  return artifact;
}

export function withClaimAssessment(
  artifact: ResearchArtifact,
  claims: string[],
): ResearchArtifact {
  return { ...artifact, claims: claims.map((claim) => assessClaim(claim, artifact.passages)) };
}

export function storeResearchArtifact(store: ResultStore, artifact: ResearchArtifact): void {
  if (!artifact.id) throw new Error("Research artifact id must not be empty");
  storeResult(store, artifact.id, {
    id: artifact.id,
    type: "research",
    timestamp: artifact.timestamp,
    artifact,
  });
}

const StringListSchema = arr(str());
const ResearchSourceSchema = obj(
  {
    rank: num(),
    url: str(),
    title: str(),
    quality: oneOf([
      "official_docs",
      "vendor_docs",
      "repo_issue",
      "blog",
      "forum",
      "news",
      "unknown",
    ] as const),
    snippet: opt(str()),
    fetch_timestamp: opt(num()),
    content_hash: opt(str()),
    fetched: opt(bool()),
    fetch_error: opt(str()),
  },
  { open: true },
);
const ResearchPassageSchema = obj(
  {
    passage_id: str(),
    source_url: str(),
    source_rank: num(),
    text: str(),
    extraction_span: opt(obj({ start: num(), end: num() }, { open: true })),
    content_hash: opt(str()),
  },
  { open: true },
);
const ClaimAssessmentSchema = obj(
  {
    claim: str(),
    status: oneOf(["supported", "contradicted", "unclear", "missing-evidence"] as const),
    supporting_passages: StringListSchema,
    contradicting_passages: StringListSchema,
    rationale: str(),
    confidence: num(),
  },
  { open: true },
);
const ResearchArtifactSchema = obj(
  {
    id: str(),
    type: lit("research"),
    timestamp: num(),
    query: str(),
    sources: arr(ResearchSourceSchema),
    passages: arr(ResearchPassageSchema),
    claims: opt(arr(ClaimAssessmentSchema)),
    provider: opt(str()),
    backend: opt(str()),
    warnings: opt(StringListSchema),
    summary: opt(str()),
    content_hash: opt(str()),
    filters: opt(
      obj(
        {
          recency: opt(oneOf(["day", "week", "month", "year"] as const)),
          domain_include: opt(StringListSchema),
          domain_exclude: opt(StringListSchema),
        },
        { open: true },
      ),
    ),
    errors: opt(arr(obj({ query: str(), error: str() }, { open: true }))),
  },
  { open: true },
);
const matchesResearchArtifactSchema = compile(ResearchArtifactSchema).check;

function isResearchArtifact<Value>(value: Value): value is Value & ResearchArtifact {
  return matchesResearchArtifactSchema(value);
}

export function getResearchArtifact(store: ResultStore, id: string): ResearchArtifact | null {
  const data = getMemoryResult(store, id);
  if (data?.type !== "research" || !isResearchArtifact(data.artifact)) return null;
  return data.artifact;
}
