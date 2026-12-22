import { isRuntimeArray } from "@choco-pi/shared/runtime-values";
import {
  arr,
  bool,
  compile,
  lit,
  map,
  nullable,
  num,
  obj,
  oneOf,
  opt,
  str,
  tuple,
} from "@earendil-works/pi-schema";
import { fileKindFlags, isKnownFileKind, type FileKind } from "./file-kinds.ts";
import type { ProjectLanguageProfile } from "./language-policy.ts";
import type { ProjectConventions } from "./project-conventions.ts";
import type { ProjectSnapshotFile, ProjectSnapshotSymbol } from "./project-snapshot.ts";
import type { RuleScanResult } from "./rules-scanner.ts";
import { isObjectRecord, isString, type LspBoundaryValue } from "./runtime-guards.ts";
import type { StartupScanContext } from "./startup-scan.ts";
import type { SerializedWordIndex } from "./word-index-codec.ts";

type FieldCheck<Value> = (value: LspBoundaryValue) => value is Value;

const OPEN = { open: true };

const isSnapshotFiles: FieldCheck<Record<string, ProjectSnapshotFile>> = compile(
  map(
    obj(
      {
        path: str(),
        mtimeMs: num(),
        size: num(),
        hash: opt(str()),
        language: opt(str()),
        lineCount: opt(num()),
        imports: opt(arr(str())),
        symbolCount: opt(num()),
        lastSeq: num(),
      },
      OPEN,
    ),
  ),
).check;

const isSnapshotSymbols: FieldCheck<Record<string, ProjectSnapshotSymbol[]>> = compile(
  map(
    arr(
      obj(
        {
          name: str(),
          kind: str(),
          filePath: str(),
          startLine: opt(num()),
          endLine: opt(num()),
        },
        OPEN,
      ),
    ),
  ),
).check;

const isReverseDeps: FieldCheck<Record<string, string[]>> = compile(map(arr(str()))).check;

const isSerializedWordIndex: FieldCheck<SerializedWordIndex> = compile(
  obj(
    {
      version: lit(2),
      files: arr(str()),
      postings: arr(tuple([str(), arr(num())])),
      docLengths: arr(num()),
      totalTokens: num(),
      indexedFileCount: opt(num()),
      truncated: opt(bool()),
      fileMtimes: arr(num()),
      fileSizes: opt(arr(num())),
      forward: opt(arr(tuple([num(), arr(tuple([str(), num()]))]))),
    },
    OPEN,
  ),
).check;

const isRuleScanResult: FieldCheck<RuleScanResult> = compile(
  obj(
    {
      rules: arr(obj({ source: str(), name: str(), filePath: str(), relativePath: str() }, OPEN)),
      hasCustomRules: bool(),
    },
    OPEN,
  ),
).check;

const isStartupScanContext: FieldCheck<StartupScanContext> = compile(
  obj(
    {
      cwd: str(),
      scanRoot: str(),
      projectRoot: nullable(str()),
      canWarmCaches: bool(),
      reason: opt(
        oneOf(["home-dir", "no-project-root", "too-many-source-files", "too-many-entries"]),
      ),
      sourceFileCount: opt(num()),
      computedAt: opt(num()),
    },
    OPEN,
  ),
).check;

const isProjectConventions: FieldCheck<ProjectConventions> = compile(
  obj(
    {
      frameworks: arr(
        obj({ id: str(), confidence: oneOf(["high", "medium", "low"]), signals: arr(str()) }, OPEN),
      ),
      testRunners: arr(str()),
      buildTools: arr(str()),
      agentDocs: arr(obj({ filePath: str(), lineCount: num() }, OPEN)),
    },
    OPEN,
  ),
).check;

const isKindFlags = compile(map(bool())).check;
const isKindCounts = compile(map(num())).check;

interface KnownKindEntries<Value> extends Partial<Record<FileKind, Value>> {}

function knownKindEntries<Value>(record: Record<string, Value>): KnownKindEntries<Value> {
  const known: KnownKindEntries<Value> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (isKnownFileKind(key)) known[key] = entry;
  }
  return known;
}

function parseLanguageProfile(value: LspBoundaryValue): ProjectLanguageProfile | undefined {
  if (!isObjectRecord(value)) return undefined;
  const { present, configured, counts, detectedKinds } = value;
  if (!isKindFlags(present) || !isKindFlags(configured) || !isKindCounts(counts)) return undefined;
  if (!isRuntimeArray(detectedKinds) || !detectedKinds.every(isString)) return undefined;
  return {
    present: fileKindFlags((kind) => present[kind] ?? false),
    configured: knownKindEntries(configured),
    counts: knownKindEntries(counts),
    detectedKinds: detectedKinds.filter(isString).filter(isKnownFileKind),
  };
}

export interface ProjectSnapshotPayload {
  files: Record<string, ProjectSnapshotFile>;
  symbols: Record<string, ProjectSnapshotSymbol[]>;
  reverseDeps: Record<string, string[]>;
  wordIndex: SerializedWordIndex | undefined;
  projectRulesScan: RuleScanResult | undefined;
  startupScan: StartupScanContext | undefined;
  languageProfile: ProjectLanguageProfile | undefined;
  conventions: ProjectConventions | undefined;
}

export function parseProjectSnapshotPayload(
  value: Record<string, LspBoundaryValue>,
): ProjectSnapshotPayload {
  const { files, symbols, reverseDeps, wordIndex, projectRulesScan, startupScan } = value;
  return {
    files: isSnapshotFiles(files) ? files : {},
    symbols: isSnapshotSymbols(symbols) ? symbols : {},
    reverseDeps: isReverseDeps(reverseDeps) ? reverseDeps : {},
    wordIndex: isSerializedWordIndex(wordIndex) ? wordIndex : undefined,
    projectRulesScan: isRuleScanResult(projectRulesScan) ? projectRulesScan : undefined,
    startupScan: isStartupScanContext(startupScan) ? startupScan : undefined,
    languageProfile: parseLanguageProfile(value.languageProfile),
    conventions: isProjectConventions(value.conventions) ? value.conventions : undefined,
  };
}
