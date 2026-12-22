import { PathKeyedMap } from "./path-keyed-map.ts";
import { normalizeEphemeralMapKey } from "./path-utils.ts";
import { isBoolean, isString, type LspBoundaryValue } from "./runtime-guards.ts";

export interface WordHit {
  file: string;
  line: number;
}

export const wordIndexKey = normalizeEphemeralMapKey;

export interface WordIndex {
  postings: Map<string, WordHit[]>;
  docLengths: PathKeyedMap<number>;
  totalTokens: number;
  docCount: number;
  truncated?: boolean;
  forward?: PathKeyedMap<Map<string, number>>;
  fileMtimes: PathKeyedMap<number>;
  fileSizes: PathKeyedMap<number>;
}

export interface SerializedWordIndex {
  version: 2;
  files: string[];
  postings: Array<[string, number[]]>;
  docLengths: number[];
  totalTokens: number;
  indexedFileCount?: number;
  truncated?: boolean;
  fileMtimes: number[];
  fileSizes?: number[];
  forward?: Array<[number, Array<[string, number]>]>;
}

const WORD_INDEX_FORMAT_VERSION = 2;

export function serializeWordIndex(index: WordIndex): SerializedWordIndex {
  const files = [...index.docLengths.keys()];
  const fileIndex = new Map<string, number>();
  files.forEach((file, i) => fileIndex.set(file, i));

  const postings: Array<[string, number[]]> = [];
  for (const [token, hits] of index.postings) {
    const flat: number[] = [];
    for (const hit of hits) {
      const idx = fileIndex.get(hit.file);
      if (idx === undefined) continue;
      flat.push(idx, hit.line);
    }
    if (flat.length > 0) postings.push([token, flat]);
  }

  const forward: Array<[number, Array<[string, number]>]> | undefined = index.forward
    ? files.map((file, i) => [i, [...(index.forward!.get(file) ?? new Map()).entries()]])
    : undefined;

  return {
    version: WORD_INDEX_FORMAT_VERSION,
    files,
    postings,
    docLengths: files.map((file) => index.docLengths.get(file) ?? 0),
    totalTokens: index.totalTokens,
    indexedFileCount: index.docCount,
    truncated: index.truncated,
    fileMtimes: files.map((file) => index.fileMtimes.get(file) ?? 0),
    fileSizes: files.map((file) => index.fileSizes.get(file) ?? 0),
    forward,
  };
}

function isArrayOfLength(value: LspBoundaryValue, length: number): boolean {
  return Array.isArray(value) && value.length === length;
}

function hasAlignedWordIndexTables(data: SerializedWordIndex): boolean {
  if (!Array.isArray(data.files) || !Array.isArray(data.postings)) return false;
  const fileCount = data.files.length;
  return (
    isArrayOfLength(data.docLengths, fileCount) &&
    isArrayOfLength(data.fileMtimes, fileCount) &&
    Number.isFinite(data.totalTokens)
  );
}

function hasValidOptionalWordIndexFields(data: SerializedWordIndex): boolean {
  return (
    (data.indexedFileCount === undefined || Number.isFinite(data.indexedFileCount)) &&
    (data.truncated === undefined || isBoolean(data.truncated)) &&
    (data.fileSizes === undefined || isArrayOfLength(data.fileSizes, data.files.length)) &&
    (data.forward === undefined || Array.isArray(data.forward))
  );
}

function hasValidWordIndexHeader(
  data: SerializedWordIndex | null | undefined,
): data is SerializedWordIndex {
  if (!data || data.version !== WORD_INDEX_FORMAT_VERSION) return false;
  return hasAlignedWordIndexTables(data) && hasValidOptionalWordIndexFields(data);
}

interface WordIndexFileTables {
  docLengths: PathKeyedMap<number>;
  fileMtimes: PathKeyedMap<number>;
  fileSizes: PathKeyedMap<number>;
}

function readWordIndexFileTables(data: SerializedWordIndex): WordIndexFileTables | null {
  const docLengths = new PathKeyedMap<number>(wordIndexKey);
  const fileMtimes = new PathKeyedMap<number>(wordIndexKey);
  const fileSizes = new PathKeyedMap<number>(wordIndexKey);
  for (let i = 0; i < data.files.length; i += 1) {
    const file = data.files[i];
    const docLength = data.docLengths[i];
    const fileMtime = data.fileMtimes[i];
    if (!isString(file) || !Number.isFinite(docLength) || !Number.isFinite(fileMtime)) {
      return null;
    }
    docLengths.set(file, docLength);
    fileMtimes.set(file, fileMtime);
  }
  const sizes = data.fileSizes;
  if (Array.isArray(sizes)) {
    for (let i = 0; i < data.files.length; i += 1) {
      if (!Number.isFinite(sizes[i])) return null;
      fileSizes.set(data.files[i], sizes[i]);
    }
  }
  return { docLengths, fileMtimes, fileSizes };
}

function readPostingHits(files: readonly string[], flat: readonly number[]): WordHit[] | null {
  const hits: WordHit[] = [];
  for (let i = 0; i < flat.length; i += 2) {
    const fileIndex = flat[i];
    const line = flat[i + 1];
    if (!Number.isInteger(fileIndex) || !Number.isFinite(line)) return null;
    const file = files[fileIndex];
    if (file === undefined) return null;
    hits.push({ file, line });
  }
  return hits;
}

function readWordIndexPostings(data: SerializedWordIndex): Map<string, WordHit[]> | null {
  const postings = new Map<string, WordHit[]>();
  for (const entry of data.postings) {
    if (!Array.isArray(entry) || entry.length !== 2) return null;
    const [token, flat] = entry;
    if (!isString(token) || !Array.isArray(flat) || flat.length % 2 !== 0) return null;
    const hits = readPostingHits(data.files, flat);
    if (!hits) return null;
    if (hits.length > 0) postings.set(token, hits);
  }
  return postings;
}

function readTokenCounts(
  tokenCounts: readonly (readonly [string, number])[],
): Map<string, number> | null {
  const perToken = new Map<string, number>();
  for (const pair of tokenCounts) {
    if (!Array.isArray(pair) || pair.length !== 2) return null;
    const [token, count] = pair;
    if (!isString(token) || !Number.isFinite(count)) return null;
    perToken.set(token, count);
  }
  return perToken;
}

type ForwardIndexRead =
  | { kind: "absent" }
  | { kind: "invalid" }
  | { kind: "present"; forward: PathKeyedMap<Map<string, number>> };

function readWordIndexForward(data: SerializedWordIndex): ForwardIndexRead {
  if (!Array.isArray(data.forward)) return { kind: "absent" };
  const forward = new PathKeyedMap<Map<string, number>>(wordIndexKey);
  for (const entry of data.forward) {
    if (!Array.isArray(entry) || entry.length !== 2) return { kind: "invalid" };
    const [fileIdx, tokenCounts] = entry;
    if (!Number.isInteger(fileIdx)) return { kind: "invalid" };
    const file = data.files[fileIdx];
    if (file === undefined || !Array.isArray(tokenCounts)) return { kind: "invalid" };
    const perToken = readTokenCounts(tokenCounts);
    if (!perToken) return { kind: "invalid" };
    forward.set(file, perToken);
  }
  return { kind: "present", forward };
}

export function deserializeWordIndex(
  data: SerializedWordIndex | null | undefined,
): WordIndex | null {
  if (!hasValidWordIndexHeader(data)) return null;
  const tables = readWordIndexFileTables(data);
  if (!tables) return null;
  const postings = readWordIndexPostings(data);
  if (!postings) return null;
  const forward = readWordIndexForward(data);
  if (forward.kind === "invalid") return null;
  return {
    postings,
    docLengths: tables.docLengths,
    totalTokens: data.totalTokens,
    docCount: data.files.length,
    truncated: data.truncated === true,
    forward: forward.kind === "present" ? forward.forward : undefined,
    fileMtimes: tables.fileMtimes,
    fileSizes: tables.fileSizes,
  };
}
