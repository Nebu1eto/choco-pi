import { arr, bool, compile, lit, map, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { ActionableWarningsReport } from "./actionable-warnings.ts";
import { CachedAdvisoryProvenanceSchema } from "./advisory-provenance.ts";
import type { CodeQualityWarningsReport } from "./code-quality-warnings.ts";
import { finite } from "./runtime-guards.ts";
import type { TurnEndFindingsCache } from "./git-guard.ts";
import type { OpengrepResult } from "./opengrep-client.ts";
import type { TestRunnerFindingsCache } from "./project-diagnostics/runner-adapters/runner-findings.ts";
import type { RuntimeGuard } from "../tools/runtime-values.ts";

export interface TurnEndFindingsSignature {
  signature: string;
  sessionId: string;
}

export interface SessionStartGuidance {
  content: string;
}

const TestFailureSchema = obj(
  { name: str(), message: str(), location: opt(str()), stack: opt(str()) },
  { open: true },
);

const TestResultSchema = obj(
  {
    file: str(),
    sourceFile: str(),
    runner: str(),
    passed: num(),
    failed: num(),
    skipped: num(),
    failures: arr(TestFailureSchema),
    duration: opt(num()),
    error: opt(str()),
  },
  { open: true },
);

export const isTestRunnerFindingsCache: RuntimeGuard<TestRunnerFindingsCache> = compile(
  obj(
    {
      content: str(),
      stale: opt(bool()),
      results: opt(arr(TestResultSchema)),
      testRunGeneration: opt(num()),
      launchedFrom: opt(CachedAdvisoryProvenanceSchema),
      publishedAgainst: opt(CachedAdvisoryProvenanceSchema),
      provenance: opt(CachedAdvisoryProvenanceSchema),
      superseded: opt(bool()),
    },
    { open: true },
  ),
).check;

export const isPartialTurnEndFindingsCache: RuntimeGuard<Partial<TurnEndFindingsCache>> = compile(
  obj(
    {
      content: opt(str()),
      hasBlockers: opt(bool()),
      affectedFiles: opt(arr(str())),
      sessionId: opt(str()),
      projectSeqStart: opt(finite()),
      projectSeqEnd: opt(finite()),
      fileSeqByPath: opt(map(finite())),
      fileContentHashes: opt(map(str())),
      affectedFilesTruncated: opt(bool()),
      blockingFiles: opt(arr(str())),
      consumed: opt(bool()),
      testFailures: opt(bool()),
      testFailureContent: opt(str()),
      testFailureFiles: opt(arr(str())),
      blockerContent: opt(str()),
      provenance: opt(CachedAdvisoryProvenanceSchema),
    },
    { open: true },
  ),
).check;

export const isTurnEndFindingsSignature: RuntimeGuard<TurnEndFindingsSignature> = compile(
  obj({ signature: str(), sessionId: str() }, { open: true }),
).check;

export const isSessionStartGuidance: RuntimeGuard<SessionStartGuidance> = compile(
  obj({ content: str() }, { open: true }),
).check;

const ActionableWarningActionSchema = obj(
  {
    title: str(),
    kind: opt(str()),
    isPreferred: opt(bool()),
    hasEdit: bool(),
    hasCommand: bool(),
    autoFixEligible: bool(),
    skipReason: opt(str()),
  },
  { open: true },
);

const ActionableWarningRecordSchema = obj(
  {
    id: str(),
    filePath: str(),
    displayPath: str(),
    line: opt(num()),
    column: opt(num()),
    severity: oneOf(["warning", "error", "info", "hint"]),
    tool: str(),
    source: opt(str()),
    code: opt(str()),
    rule: opt(str()),
    message: str(),
    fixSuggestion: opt(str()),
    fixKind: opt(str()),
    autoFixAvailable: opt(bool()),
    actions: arr(ActionableWarningActionSchema),
    suppressed: bool(),
    suppressionReason: opt(str()),
    origin: oneOf(["dispatch", "lsp", "merged"]),
  },
  { open: true },
);

export const isActionableWarningsReport: RuntimeGuard<ActionableWarningsReport> = compile(
  obj(
    {
      generatedAt: str(),
      scope: lit("turn_delta"),
      sessionId: str(),
      turnIndex: num(),
      projectSeqStart: opt(num()),
      projectSeqEnd: opt(num()),
      deltaOnly: bool(),
      includeLspCodeActions: bool(),
      files: arr(
        obj(
          {
            filePath: str(),
            displayPath: str(),
            fileSeq: opt(num()),
            warnings: arr(ActionableWarningRecordSchema),
          },
          { open: true },
        ),
      ),
      summary: obj(
        {
          warnings: num(),
          unsuppressed: num(),
          suppressed: num(),
          files: num(),
          actions: num(),
          autoFixEligible: num(),
          byTier: opt(
            obj({ warning: num(), info: num(), hint: num(), error: num() }, { open: true }),
          ),
        },
        { open: true },
      ),
    },
    { open: true },
  ),
).check;

const CodeQualityWarningRecordSchema = obj(
  {
    id: str(),
    filePath: str(),
    displayPath: str(),
    line: opt(num()),
    column: opt(num()),
    severity: oneOf(["warning", "info", "hint"]),
    tool: str(),
    rule: opt(str()),
    code: opt(str()),
    message: str(),
    category: oneOf(["maintainability", "type-safety", "duplication", "style", "other"]),
    origin: lit("dispatch"),
  },
  { open: true },
);

export const isCodeQualityWarningsReport: RuntimeGuard<CodeQualityWarningsReport> = compile(
  obj(
    {
      generatedAt: str(),
      scope: lit("turn_delta"),
      sessionId: str(),
      turnIndex: num(),
      projectSeqStart: opt(num()),
      projectSeqEnd: opt(num()),
      deltaOnly: lit(true),
      files: arr(
        obj(
          {
            filePath: str(),
            displayPath: str(),
            fileSeq: opt(num()),
            warnings: arr(CodeQualityWarningRecordSchema),
          },
          { open: true },
        ),
      ),
      summary: obj(
        {
          warnings: num(),
          files: num(),
          byTier: opt(obj({ warning: num(), info: num(), hint: num() }, { open: true })),
          topRules: arr(obj({ rule: str(), count: num() }, { open: true })),
        },
        { open: true },
      ),
    },
    { open: true },
  ),
).check;

const OpengrepFindingSchema = obj(
  {
    checkId: str(),
    path: str(),
    startLine: num(),
    startCol: num(),
    endLine: num(),
    endCol: num(),
    message: str(),
    severity: str(),
    cwe: opt(arr(str())),
  },
  { open: true },
);

export const isOpengrepResult: RuntimeGuard<OpengrepResult> = compile(
  obj(
    {
      success: bool(),
      findings: arr(OpengrepFindingSchema),
      scannedAt: str(),
      summary: opt(str()),
    },
    { open: true },
  ),
).check;
