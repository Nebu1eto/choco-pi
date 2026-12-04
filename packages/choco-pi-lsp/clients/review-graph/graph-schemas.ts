import {
  arr,
  bool,
  compile,
  lit,
  num,
  obj,
  oneOf,
  opt,
  str,
  tuple,
} from "@earendil-works/pi-schema";
import {
  isProtocolDictionary,
  UnverifiedProtocolDictionarySchema,
  type RuntimeGuard,
} from "../../tools/runtime-values.ts";
import type { ReviewGraphEdge, ReviewGraphNode, ReviewGraphPersistCoverage } from "./types.ts";

const ReviewGraphNodeSchema = obj(
  {
    id: str(),
    kind: oneOf(["file", "symbol", "module", "external"]),
    language: str(),
    filePath: opt(str()),
    symbolName: opt(str()),
    symbolKind: opt(str()),
    exported: opt(bool()),
    qualifiedName: opt(str()),
    provenance: opt(lit("lsp")),
    metadata: opt(UnverifiedProtocolDictionarySchema),
  },
  { open: true },
);

const ReviewGraphEdgeSchema = obj(
  {
    from: str(),
    to: str(),
    kind: oneOf(["contains", "defines", "imports", "calls", "references"]),
    metadata: opt(UnverifiedProtocolDictionarySchema),
    resolution: opt(oneOf(["exact", "import", "receiver-type", "name-only", "unresolved"])),
  },
  { open: true },
);

const ReviewGraphPersistCoverageSchema = obj(
  {
    partial: bool(),
    cap: num(),
    totalNodes: num(),
    totalEdges: num(),
    persistedNodes: num(),
    persistedEdges: num(),
    totalFiles: num(),
    persistedFiles: num(),
    sourceFilesTruncated: opt(lit(true)),
    inProgress: opt(lit(true)),
  },
  { open: true },
);

const GitStampSchema = obj({ headCommit: str(), worktreeRoot: str() }, { open: true });
const FileStampEntrySchema = tuple([str(), str()]);

/** The graph body every persisted review-graph snapshot and checkpoint carries. */
export interface PersistedGraphBody {
  version: string;
  builtAt: string;
  nodes: Array<[string, ReviewGraphNode]>;
  edges: ReviewGraphEdge[];
  gitStamp?: { headCommit: string; worktreeRoot: string };
}

export interface PersistedGraphData extends PersistedGraphBody {
  signature: string;
  fileSignatures?: Array<[string, string]>;
  fileHashes?: Array<[string, string]>;
  coverage?: ReviewGraphPersistCoverage;
}

export interface ReviewGraphCheckpointData extends PersistedGraphBody {
  inProgress: true;
  targetFileCount: number;
  processedFiles: Array<[string, string]>;
  ignoredIdsHash: string;
}

const graphBodyProperties = {
  version: str(),
  builtAt: str(),
  nodes: arr(tuple([str(), ReviewGraphNodeSchema])),
  edges: arr(ReviewGraphEdgeSchema),
  gitStamp: opt(GitStampSchema),
};

function hasProtocolMetadata(body: PersistedGraphBody): boolean {
  const isMetadata = (entry: ReviewGraphNode | ReviewGraphEdge): boolean =>
    entry.metadata === undefined || isProtocolDictionary(entry.metadata);
  return body.nodes.every(([, node]) => isMetadata(node)) && body.edges.every(isMetadata);
}

const isPersistedGraphRecord = compile(
  obj(
    {
      ...graphBodyProperties,
      signature: str(),
      fileSignatures: opt(arr(FileStampEntrySchema)),
      fileHashes: opt(arr(FileStampEntrySchema)),
      coverage: opt(ReviewGraphPersistCoverageSchema),
    },
    { open: true },
  ),
).check;

export const isPersistedGraphData: RuntimeGuard<PersistedGraphData> = (
  value,
): value is PersistedGraphData => isPersistedGraphRecord(value) && hasProtocolMetadata(value);

const isReviewGraphCheckpointRecord = compile(
  obj(
    {
      ...graphBodyProperties,
      inProgress: lit(true),
      targetFileCount: num(),
      processedFiles: arr(FileStampEntrySchema),
      ignoredIdsHash: str(),
    },
    { open: true },
  ),
).check;

export const isReviewGraphCheckpointData: RuntimeGuard<ReviewGraphCheckpointData> = (
  value,
): value is ReviewGraphCheckpointData =>
  isReviewGraphCheckpointRecord(value) && hasProtocolMetadata(value);
