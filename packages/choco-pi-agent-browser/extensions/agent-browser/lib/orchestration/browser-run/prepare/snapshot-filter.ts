import {
  hasRuntimeType,
  isRecord,
  type RuntimeRecord,
  type RuntimeValue,
} from "../../../parsing.ts";
import { buildAgentBrowserResultCategoryDetails } from "../../../results/categories.ts";
import { buildSnapshotPresentation } from "../../../results/snapshot.ts";
import {
  extractRefSnapshotFromData,
  type SessionRefSnapshot,
} from "../../../session-page-state.ts";
import type { CompatibilityWorkaround } from "../../../runtime.ts";
import { collectScrollPositionSnapshot } from "../diagnostics.ts";
import { buildSessionDetailFields, runSessionCommandData } from "../session-state.ts";
import type { SessionArtifactManifest } from "../../../results/contracts.ts";
import type { PersistentSessionArtifactStore } from "../../../temp.ts";
import type { AgentBrowserToolResult, BrowserRunOptions } from "../types.ts";

export interface SnapshotFilterResult {
  artifactManifest?: SessionArtifactManifest;
  result: AgentBrowserToolResult;
}

type SnapshotCommandData = Awaited<ReturnType<typeof runSessionCommandData>>;

interface FilteredSnapshotData {
  data: RuntimeRecord<RuntimeValue>;
  matchedRefs: number;
  totalRefs: number;
  totalLines: number;
  visibleLines: number;
}

interface SnapshotFilterRequest {
  cleanArgs: string[];
  diff?: boolean;
  role?: string;
  search?: string;
  viewport?: boolean;
}

function readOptionValue(commandTokens: string[], index: number): string | undefined {
  const value = commandTokens[index + 1];
  return value !== undefined && !value.startsWith("-") ? value : undefined;
}

function parseRoleFilter(value: string): string | undefined {
  const roleMatch = /^role=(.+)$/i.exec(value.trim());
  return roleMatch?.[1] ? roleMatch[1].trim().toLowerCase() : undefined;
}

function parseSnapshotFilterRequest(commandTokens: string[]): SnapshotFilterRequest | undefined {
  if (commandTokens[0] !== "snapshot") return undefined;
  const cleanArgs: string[] = [];
  let role: string | undefined;
  let search: string | undefined;
  for (let index = 0; index < commandTokens.length; index += 1) {
    const token = commandTokens[index];
    if (token === "--viewport" || token === "--diff") continue;
    const value =
      token === "--search" || token === "--filter"
        ? readOptionValue(commandTokens, index)
        : undefined;
    if (value === undefined) {
      cleanArgs.push(token);
      continue;
    }
    if (token === "--search") search = value;
    else role = parseRoleFilter(value) ?? role;
    index += 1;
  }
  const viewport = commandTokens.includes("--viewport");
  const diff = commandTokens.includes("--diff");
  if (!search && !role && !viewport && !diff) return undefined;
  return { cleanArgs, diff, role, search, viewport };
}

interface SnapshotDiffSummary {
  addedRefs: string[];
  changedRefs: string[];
  removedRefs: string[];
  summary: string;
  unchangedRefs: number;
}

function buildSnapshotDiff(
  previous: SessionRefSnapshot | undefined,
  current: SessionRefSnapshot | undefined,
): SnapshotDiffSummary | undefined {
  if (!current) return undefined;
  const currentRefs = current.refs ?? {};
  const previousRefs = previous?.refs ?? {};
  if (!previous)
    return {
      addedRefs: Object.keys(currentRefs),
      changedRefs: [],
      removedRefs: [],
      summary: `Snapshot diff: no previous snapshot; ${Object.keys(currentRefs).length} current refs recorded.`,
      unchangedRefs: 0,
    };
  const addedRefs: string[] = [];
  const removedRefs: string[] = [];
  const changedRefs: string[] = [];
  let unchangedRefs = 0;
  for (const refId of Object.keys(currentRefs)) {
    const currentRef = currentRefs[refId];
    const previousRef = previousRefs[refId];
    if (!previousRef) {
      addedRefs.push(refId);
      continue;
    }
    if (previousRef.role !== currentRef.role || previousRef.name !== currentRef.name)
      changedRefs.push(refId);
    else unchangedRefs += 1;
  }
  for (const refId of Object.keys(previousRefs)) if (!currentRefs[refId]) removedRefs.push(refId);
  return {
    addedRefs,
    changedRefs,
    removedRefs,
    summary: `Snapshot diff: +${addedRefs.length} / -${removedRefs.length} / Δ${changedRefs.length} refs versus previous snapshot.`,
    unchangedRefs,
  };
}

function refMatchesFilter(
  refValue: RuntimeRecord<RuntimeValue>,
  request: SnapshotFilterRequest,
  normalizedSearch: string | undefined,
): boolean {
  const role = hasRuntimeType(refValue.role, "string") ? refValue.role.toLowerCase() : "";
  const name = hasRuntimeType(refValue.name, "string") ? refValue.name : "";
  const roleMatches = request.role ? role === request.role : true;
  const searchMatches = normalizedSearch
    ? `${role} ${name}`.toLowerCase().includes(normalizedSearch)
    : true;
  return roleMatches && searchMatches;
}

function findMatchingRefIds(
  refs: RuntimeRecord<RuntimeValue>,
  request: SnapshotFilterRequest,
  normalizedSearch: string | undefined,
): Set<string> {
  const matchingRefIds = new Set<string>();
  for (const [refId, refValue] of Object.entries(refs)) {
    if (isRecord(refValue) && refMatchesFilter(refValue, request, normalizedSearch))
      matchingRefIds.add(refId);
  }
  return matchingRefIds;
}

function describeSnapshotFilter(request: SnapshotFilterRequest): string {
  return [
    request.role ? `role=${request.role}` : undefined,
    request.search ? `search=${JSON.stringify(request.search)}` : undefined,
  ]
    .filter((part): part is string => part !== undefined)
    .join(", ");
}

function filterSnapshotData(
  data: SnapshotCommandData,
  request: SnapshotFilterRequest,
): FilteredSnapshotData | undefined {
  if (!isRecord(data)) return undefined;
  const refs = isRecord(data.refs) ? data.refs : {};
  const snapshot = hasRuntimeType(data.snapshot, "string") ? data.snapshot : "";
  const normalizedSearch = request.search?.trim().toLowerCase();
  const matchingRefIds = findMatchingRefIds(refs, request, normalizedSearch);
  const lines = snapshot.split(/\r?\n/);
  const visibleLines = lines.filter((line) => {
    const normalizedLine = line.toLowerCase();
    if (normalizedSearch && normalizedLine.includes(normalizedSearch)) return true;
    return [...matchingRefIds].some(
      (refId) => line.includes(`[ref=${refId}]`) || line.includes(`ref=${refId}`),
    );
  });
  const filteredRefs = Object.fromEntries(
    Object.entries(refs).filter(([refId]) => matchingRefIds.has(refId)),
  );
  const filteredSnapshot =
    visibleLines.length > 0
      ? visibleLines.join("\n")
      : `(no snapshot lines matched ${describeSnapshotFilter(request)})`;
  return {
    data: { ...data, refs: filteredRefs, snapshot: filteredSnapshot },
    matchedRefs: Object.keys(filteredRefs).length,
    totalRefs: Object.keys(refs).length,
    totalLines: lines.filter((line) => line.length > 0).length,
    visibleLines: visibleLines.length,
  };
}

interface SnapshotFilterOptions {
  artifactManifest?: SessionArtifactManifest;
  commandTokens: string[];
  compatibilityWorkaround?: CompatibilityWorkaround;
  cwd: string;
  effectiveArgs: string[];
  managedSessionRestoreDisabled: () => boolean;
  persistentArtifactStore?: PersistentSessionArtifactStore;
  redactedArgs: string[];
  previousRefSnapshot?: SessionRefSnapshot;
  sessionMode: "auto" | "fresh";
  namespace?: string;
  sessionName?: string;
  sessionStateKey?: string;
  sessionPageState: BrowserRunOptions["state"]["sessionPageState"];
  sessionPageStateUpdate: ReturnType<BrowserRunOptions["state"]["sessionPageState"]["beginUpdate"]>;
  signal?: AbortSignal;
  usedImplicitSession: boolean;
}

interface SnapshotFilterOutcome {
  diff: SnapshotDiffSummary | undefined;
  filtered: FilteredSnapshotData;
  fullSnapshot: SessionRefSnapshot | undefined;
  request: SnapshotFilterRequest;
  summary: string;
  viewport: Awaited<ReturnType<typeof collectScrollPositionSnapshot>>;
}

function isContentFilter(request: SnapshotFilterRequest): boolean {
  return Boolean(request.role) || Boolean(request.search);
}

function countSnapshotRefs(snapshotData: RuntimeRecord<RuntimeValue>): number {
  return isRecord(snapshotData.refs) ? Object.keys(snapshotData.refs).length : 0;
}

function buildUnfilteredSnapshotData(
  snapshotData: SnapshotCommandData,
): FilteredSnapshotData | undefined {
  if (!isRecord(snapshotData)) return undefined;
  const snapshotText = hasRuntimeType(snapshotData.snapshot, "string")
    ? snapshotData.snapshot
    : undefined;
  const snapshotLineCount =
    snapshotText?.split(/\r?\n/).filter((line) => line.length > 0).length ?? 0;
  return {
    data: snapshotData,
    matchedRefs: countSnapshotRefs(snapshotData),
    totalLines: snapshotLineCount,
    totalRefs: countSnapshotRefs(snapshotData),
    visibleLines: snapshotLineCount,
  };
}

function buildContentFilterSummary(
  request: SnapshotFilterRequest,
  filtered: FilteredSnapshotData,
): string {
  const roleText = request.role ? ` role=${request.role}` : "";
  const searchText = request.search ? ` search ${JSON.stringify(request.search)}` : "";
  const lineNoun = filtered.visibleLines === 1 ? "line" : "lines";
  return `Snapshot filter: ${filtered.matchedRefs}/${filtered.totalRefs} direct refs matched${roleText}${searchText}; ${filtered.visibleLines} surrounding snapshot ${lineNoun} shown.`;
}

function buildSnapshotFilterSummary(
  request: SnapshotFilterRequest,
  filtered: FilteredSnapshotData,
  diff: SnapshotDiffSummary | undefined,
): string {
  if (isContentFilter(request)) return buildContentFilterSummary(request, filtered);
  if (request.diff) return diff?.summary ?? "Snapshot diff unavailable.";
  return "Snapshot viewport metadata collected.";
}

function buildViewportText(viewport: SnapshotFilterOutcome["viewport"]): string | undefined {
  if (!viewport) return undefined;
  return `Viewport: ${viewport.innerWidth}×${viewport.innerHeight}, scroll ${viewport.scrollX},${viewport.scrollY}, document ${viewport.scrollWidth}×${viewport.scrollHeight}, sampled scroll containers ${viewport.containers.length}/${viewport.containerCount}.`;
}

async function collectSnapshotFilterOutcome(
  options: SnapshotFilterOptions & { sessionName: string },
  request: SnapshotFilterRequest,
): Promise<SnapshotFilterOutcome | undefined> {
  const snapshotData = await runSessionCommandData({
    args: request.cleanArgs,
    cwd: options.cwd,
    namespace: options.namespace,
    sessionName: options.sessionName,
    signal: options.signal,
  });
  const filtered = isContentFilter(request)
    ? filterSnapshotData(snapshotData, request)
    : buildUnfilteredSnapshotData(snapshotData);
  if (!filtered) return undefined;
  const viewport = request.viewport
    ? await collectScrollPositionSnapshot({
        cwd: options.cwd,
        namespace: options.namespace,
        sessionName: options.sessionName,
        signal: options.signal,
      })
    : undefined;
  const fullSnapshot = extractRefSnapshotFromData(snapshotData);
  const diff = request.diff
    ? buildSnapshotDiff(options.previousRefSnapshot, fullSnapshot)
    : undefined;
  if (fullSnapshot)
    options.sessionPageState.applyRefSnapshot({
      sessionName: options.sessionStateKey ?? options.sessionName,
      snapshot: fullSnapshot,
      update: options.sessionPageStateUpdate,
    });
  const summary = buildSnapshotFilterSummary(request, filtered, diff);
  return { diff, filtered, fullSnapshot, request, summary, viewport };
}

function buildSnapshotFilterDetail(outcome: SnapshotFilterOutcome) {
  const { filtered, request } = outcome;
  if (!isContentFilter(request)) return undefined;
  return {
    cleanArgs: request.cleanArgs,
    matchedRefs: filtered.matchedRefs,
    role: request.role,
    search: request.search,
    totalLines: filtered.totalLines,
    totalRefs: filtered.totalRefs,
    visibleLines: filtered.visibleLines,
  };
}

function prefixSnapshotPresentation(
  presentation: Awaited<ReturnType<typeof buildSnapshotPresentation>>,
  outcome: SnapshotFilterOutcome,
): void {
  const diffText =
    outcome.diff && isContentFilter(outcome.request) ? outcome.diff.summary : undefined;
  const prefix = [outcome.summary, diffText, buildViewportText(outcome.viewport)]
    .filter((line): line is string => line !== undefined)
    .join("\n");
  const [first] = presentation.content;
  if (first?.type === "text")
    presentation.content[0] = { ...first, text: `${prefix}\n\n${first.text}` };
}

function buildSnapshotFilterResult(
  options: SnapshotFilterOptions & { sessionName: string },
  outcome: SnapshotFilterOutcome,
  presentation: Awaited<ReturnType<typeof buildSnapshotPresentation>>,
): SnapshotFilterResult {
  return {
    artifactManifest: presentation.artifactManifest,
    result: {
      content: presentation.content,
      details: {
        args: options.redactedArgs,
        artifactManifest: presentation.artifactManifest,
        artifactRetentionSummary: presentation.artifactRetentionSummary,
        command: "snapshot",
        compatibilityWorkaround: options.compatibilityWorkaround,
        data: presentation.data,
        effectiveArgs: options.effectiveArgs,
        fullOutputPath: presentation.fullOutputPath,
        fullOutputPaths: presentation.fullOutputPaths,
        refSnapshot: outcome.fullSnapshot,
        sessionMode: options.sessionMode,
        snapshotDiff: outcome.diff,
        snapshotFilter: buildSnapshotFilterDetail(outcome),
        snapshotViewport: outcome.viewport,
        ...buildAgentBrowserResultCategoryDetails({
          args: options.effectiveArgs,
          command: "snapshot",
          succeeded: true,
        }),
        ...buildSessionDetailFields(
          options.sessionName,
          options.usedImplicitSession,
          options.namespace,
          options.managedSessionRestoreDisabled(),
        ),
        summary: outcome.summary,
      },
      isError: false,
    },
  };
}

export async function trySnapshotFilter(
  options: SnapshotFilterOptions,
): Promise<SnapshotFilterResult | undefined> {
  const request = parseSnapshotFilterRequest(options.commandTokens);
  const { sessionName } = options;
  if (!request || !sessionName) return undefined;
  const sessionOptions = { ...options, sessionName };
  const outcome = await collectSnapshotFilterOutcome(sessionOptions, request);
  if (!outcome) return undefined;
  const presentation = await buildSnapshotPresentation(
    outcome.filtered.data,
    options.persistentArtifactStore,
    options.artifactManifest,
  );
  prefixSnapshotPresentation(presentation, outcome);
  return buildSnapshotFilterResult(sessionOptions, outcome, presentation);
}
