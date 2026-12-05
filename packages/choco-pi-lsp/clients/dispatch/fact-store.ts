import type { ReviewGraphExtractionStatus } from "../review-graph/shared-extraction-ir.ts";
import type { ReviewGraph } from "../review-graph/types.ts";
import { normalizeFilePathLexical } from "../path-utils.ts";
import type { CommentSummary } from "./facts/comment-facts.ts";
import type { FunctionSummary } from "./facts/function-facts.ts";
import type { ImportEntry, ReExportEntry } from "./facts/import-facts.ts";
import type { TryCatchSummary } from "./facts/try-catch-facts.ts";
import type { Diagnostic } from "./types.ts";

/** Value type of every per-file fact, keyed by fact ID. */
export interface FileFacts {
  "file.content": string | null;
  "file.lineCount": number;
  "file.comments": CommentSummary[];
  "file.functionSummaries": FunctionSummary[];
  "file.functionFactsCoverage": ReviewGraphExtractionStatus;
  "file.imports": ImportEntry[];
  "file.reexports": ReExportEntry[];
  "file.importFactsCoverage": ReviewGraphExtractionStatus;
  "file.tryCatchSummaries": TryCatchSummary[];
}

/** Value type of every session fact, keyed by fact ID or fact ID pattern. */
export interface SessionFacts {
  "session.reviewGraph": ReviewGraph;
  [toolAvailability: `session.toolCache.${string}.available`]: boolean;
  [toolRetryAt: `session.toolCache.${string}.retryAt`]: number;
  [toolTransientAttempts: `session.toolCache.${string}.transientAttempts`]: number;
  [baseline: `session.baseline.${string}`]: Diagnostic[];
  [changedSymbols: `session.reviewGraph.changedSymbols:${string}`]: string[];
  [entitySnapshot: `session.reviewGraph.entitySnapshot:${string}`]: Map<string, string>;
}

export type FileFactId = keyof FileFacts;
export type SessionFactId = keyof SessionFacts;

export interface ReadonlyFactStore {
  getFileFact<K extends FileFactId>(filePath: string, factId: K): FileFacts[K] | undefined;
  hasFileFact(filePath: string, factId: FileFactId): boolean;
  getSessionFact<K extends SessionFactId>(factId: K): SessionFacts[K] | undefined;
  hasSessionFact(factId: SessionFactId): boolean;
}

export class FactStore implements ReadonlyFactStore {
  private readonly fileFacts = new Map<string, Partial<FileFacts>>();
  private sessionFacts: Partial<SessionFacts> = {};

  getFileFact<K extends FileFactId>(filePath: string, factId: K): FileFacts[K] | undefined {
    return this.fileFacts.get(normalizeFilePathLexical(filePath))?.[factId];
  }

  setFileFact<K extends FileFactId>(filePath: string, factId: K, value: FileFacts[K]): void {
    const key = normalizeFilePathLexical(filePath);
    let facts = this.fileFacts.get(key);
    if (!facts) {
      facts = {};
      this.fileFacts.set(key, facts);
    }
    facts[factId] = value;
  }

  hasFileFact(filePath: string, factId: FileFactId): boolean {
    const facts = this.fileFacts.get(normalizeFilePathLexical(filePath));
    return facts !== undefined && Object.hasOwn(facts, factId);
  }

  deleteFileFact(filePath: string, factId: FileFactId): void {
    const key = normalizeFilePathLexical(filePath);
    const facts = this.fileFacts.get(key);
    if (!facts) return;
    delete facts[factId];
    if (Object.keys(facts).length === 0) this.fileFacts.delete(key);
  }

  clearFileFactsFor(filePath: string): void {
    this.fileFacts.delete(normalizeFilePathLexical(filePath));
  }

  clearFileFacts(): void {
    this.fileFacts.clear();
  }

  getSessionFact<K extends SessionFactId>(factId: K): SessionFacts[K] | undefined {
    return this.sessionFacts[factId];
  }

  setSessionFact<K extends SessionFactId>(factId: K, value: SessionFacts[K]): void {
    this.sessionFacts[factId] = value;
  }

  hasSessionFact(factId: SessionFactId): boolean {
    return Object.hasOwn(this.sessionFacts, factId);
  }

  clearAll(): void {
    this.fileFacts.clear();
    this.sessionFacts = {};
  }
}
