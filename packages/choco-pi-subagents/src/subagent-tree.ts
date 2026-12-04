import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { obj, oneOf, opt } from "@earendil-works/pi-schema";
import { hostParams } from "./schema-bridge.ts";
import { promiseFrom } from "./promise-from.ts";
import type { AgentRecord } from "./types.ts";
import type { JournalAgentSnapshot } from "./revival-journal.ts";
import { getLifetimeTotal } from "./usage.ts";

export const SUBAGENT_TREE_TOOL_NAME = "subagent_tree";
export const SUBAGENT_STATUS_TOOL_NAME = "get_subagent_status";

export const TERMINAL_REASON_LIMIT = 200;

export type TreeStatusFilter = "all" | "active" | "terminal";

export interface SubagentTreeEntry {
  id: string;
  alias?: string;
  type: string;
  depth: number;
  parentId?: string;
  status: AgentRecord["status"];
  model?: string;
  tokens: number;
  toolUses: number;
  durationMs: number;
  terminalReason?: string;
}

const NON_TERMINAL_STATUSES: ReadonlySet<AgentRecord["status"]> = new Set([
  "queued",
  "running",
  "waiting_for_reply",
  "waiting_for_reset",
  "interrupted",
]);

const FAILURE_STATUSES: ReadonlySet<AgentRecord["status"]> = new Set([
  "error",
  "budget_exceeded",
  "watchdog_stopped",
]);

export function isTerminalStatus(status: AgentRecord["status"]): boolean {
  return !NON_TERMINAL_STATUSES.has(status);
}

export function isTerminalFailureStatus(status: AgentRecord["status"]): boolean {
  return FAILURE_STATUSES.has(status);
}

function truncate(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

function recordModel(record: AgentRecord): string | undefined {
  const live = record.session?.model;
  if (live !== undefined) return `${live.provider}/${live.id}`;
  if (record.spawnModel !== undefined)
    return `${record.spawnModel.provider}/${record.spawnModel.id}`;
  return record.modelProvenance?.model;
}

function terminalReason(record: AgentRecord): string | undefined {
  if (!isTerminalStatus(record.status)) return undefined;
  const cancellation = record.cancellation;
  const currentCancellation =
    cancellation?.generation === (record.resultGeneration ?? 1) ? cancellation.reason : undefined;
  const reason = record.error ?? currentCancellation;
  return reason === undefined || reason.trim() === ""
    ? undefined
    : truncate(reason, TERMINAL_REASON_LIMIT);
}

export function describeSubagent(record: AgentRecord, now = Date.now()): SubagentTreeEntry {
  const entry: SubagentTreeEntry = {
    id: record.id,
    type: record.type,
    depth: record.depth ?? 1,
    status: record.status,
    tokens: getLifetimeTotal(record.lifetimeUsage),
    toolUses: record.toolUses,
    durationMs: Math.max(0, (record.completedAt ?? now) - record.startedAt),
  };
  if (record.alias !== undefined) entry.alias = record.alias;
  if (record.parentAgentId !== undefined) entry.parentId = record.parentAgentId;
  const model = recordModel(record);
  if (model !== undefined) entry.model = model;
  const reason = terminalReason(record);
  if (reason !== undefined) entry.terminalReason = reason;
  return entry;
}

export function resolveSubagentRecord(
  records: readonly AgentRecord[],
  ref: string,
): AgentRecord | undefined {
  return (
    records.find((record) => record.id === ref) ??
    records.find((record) => record.alias === ref) ??
    records.find((record) => record.handle === ref)
  );
}

export function formatSubagentStatusLine(entry: SubagentTreeEntry): string {
  const name = entry.alias === undefined ? entry.id : `${entry.alias} (${entry.id})`;
  const parts = [
    `${name} [${entry.type}]`,
    `status=${entry.status}`,
    `depth=${entry.depth}`,
    `parent=${entry.parentId ?? "root"}`,
    `model=${entry.model ?? "unknown"}`,
    `tokens=${entry.tokens}`,
    `tools=${entry.toolUses}`,
    `duration=${Math.round(entry.durationMs / 1000)}s`,
  ];
  if (entry.terminalReason !== undefined) parts.push(`reason=${entry.terminalReason}`);
  return parts.join(" | ");
}

function matchesFilter(record: AgentRecord, filter: TreeStatusFilter): boolean {
  if (filter === "all") return true;
  return filter === "terminal" ? isTerminalStatus(record.status) : !isTerminalStatus(record.status);
}

export type SubagentTreeView =
  | { kind: "ok"; text: string; entries: SubagentTreeEntry[] }
  | { kind: "unknown-root"; ref: string };

type TreeOptions = { status?: TreeStatusFilter; root?: string; now?: number; selfId?: string };

interface RenderedTree {
  lines: string[];
  entries: SubagentTreeEntry[];
}

interface TreeRender {
  children: Map<string | undefined, AgentRecord[]>;
  filter: TreeStatusFilter;
  now: number;
  selfId: string | undefined;
  seen: Set<string>;
}

function childrenByParent(records: readonly AgentRecord[]): Map<string | undefined, AgentRecord[]> {
  const byId = new Map(records.map((record) => [record.id, record]));
  const children = new Map<string | undefined, AgentRecord[]>();
  for (const record of records) {
    const parent =
      record.parentAgentId !== undefined && byId.has(record.parentAgentId)
        ? record.parentAgentId
        : undefined;
    const list = children.get(parent) ?? [];
    list.push(record);
    children.set(parent, list);
  }
  for (const list of children.values()) list.sort((a, b) => a.startedAt - b.startedAt);
  return children;
}

function renderTreeNode(tree: TreeRender, record: AgentRecord, level: number): RenderedTree {
  if (tree.seen.has(record.id)) return { lines: [], entries: [] };
  tree.seen.add(record.id);
  const below: RenderedTree = { lines: [], entries: [] };
  for (const child of tree.children.get(record.id) ?? []) {
    const rendered = renderTreeNode(tree, child, level + 1);
    below.lines.push(...rendered.lines);
    below.entries.push(...rendered.entries);
  }
  const matches = matchesFilter(record, tree.filter);
  if (!matches && below.lines.length === 0) return below;
  const entry = describeSubagent(record, tree.now);
  const marker = matches ? "-" : "·";
  const you = record.id === tree.selfId ? " <- you" : "";
  return {
    lines: [
      `${"  ".repeat(level)}${marker} ${formatSubagentStatusLine(entry)}${you}`,
      ...below.lines,
    ],
    entries: matches ? [entry, ...below.entries] : below.entries,
  };
}

function treeHeader(entries: SubagentTreeEntry[], filter: TreeStatusFilter, options: TreeOptions) {
  const rootNote = options.root === undefined ? "" : `, root: ${options.root}`;
  const summary = `Subagent tree: ${entries.length} matching record${entries.length === 1 ? "" : "s"} (filter: ${filter}${rootNote})`;
  return options.selfId === undefined ? summary : `${summary}\nRoot: /root`;
}

export function buildSubagentTree(
  records: readonly AgentRecord[],
  options: TreeOptions = {},
): SubagentTreeView {
  const filter = options.status ?? "all";
  const now = options.now ?? Date.now();
  const children = childrenByParent(records);
  let tops: AgentRecord[];
  if (options.root === undefined) {
    tops = children.get(undefined) ?? [];
  } else {
    const scoped = resolveSubagentRecord(records, options.root);
    if (scoped === undefined) return { kind: "unknown-root", ref: options.root };
    tops = [scoped];
  }

  const tree: TreeRender = {
    children,
    filter,
    now,
    selfId: options.selfId,
    seen: new Set(),
  };
  const lines: string[] = [];
  const entries: SubagentTreeEntry[] = [];
  for (const top of tops) {
    const rendered = renderTreeNode(tree, top, 0);
    lines.push(...rendered.lines);
    entries.push(...rendered.entries);
  }

  const header = treeHeader(entries, filter, options);
  const text = lines.length === 0 ? `${header}\nNo agents.` : `${header}\n${lines.join("\n")}`;
  return { kind: "ok", text, entries };
}

export interface SubagentStatusBatch {
  text: string;
  entries: SubagentTreeEntry[];
  unknown: string[];
}

export function buildSubagentStatusBatch(
  records: readonly AgentRecord[],
  refs: readonly string[],
  now = Date.now(),
): SubagentStatusBatch {
  const lines: string[] = [];
  const entries: SubagentTreeEntry[] = [];
  const unknown: string[] = [];
  for (const ref of refs) {
    const record = resolveSubagentRecord(records, ref);
    if (record === undefined) {
      unknown.push(ref);
      lines.push(`${ref} | status=unknown`);
      continue;
    }
    const entry = describeSubagent(record, now);
    entries.push(entry);
    lines.push(formatSubagentStatusLine(entry));
  }
  return { text: lines.join("\n"), entries, unknown };
}

export function scopedTreeRecords(records: readonly AgentRecord[], selfId: string): AgentRecord[] {
  const self = records.find((record) => record.id === selfId);
  if (self === undefined) return [];
  if (self.admissionRoot !== undefined) {
    return records.filter((record) => record.admissionRoot === self.admissionRoot);
  }
  const byId = new Map(records.map((record) => [record.id, record]));
  const topOf = (record: AgentRecord): string => {
    const seen = new Set<string>();
    let current = record;
    while (current.parentAgentId !== undefined && !seen.has(current.id)) {
      seen.add(current.id);
      const parent = byId.get(current.parentAgentId);
      if (parent === undefined) return current.parentAgentId;
      current = parent;
    }
    return current.id;
  };
  const top = topOf(self);
  return records.filter((record) => record.admissionRoot === undefined && topOf(record) === top);
}

export interface ScopedSubagentTreeContext {
  manager: { listAgents(): AgentRecord[] };
  agentId: string;
}

export interface ScopedSubagentTreeAgent {
  id: string;
  alias?: string;
  type: string;
  depth: number;
  parent_id?: string;
  status: AgentRecord["status"];
  model?: string;
  tokens: number;
  tool_uses: number;
  duration_ms: number;
  terminal_reason?: string;
}

function toScopedAgentEntry(entry: SubagentTreeEntry): ScopedSubagentTreeAgent {
  const mapped: ScopedSubagentTreeAgent = {
    id: entry.id,
    type: entry.type,
    depth: entry.depth,
    status: entry.status,
    tokens: entry.tokens,
    tool_uses: entry.toolUses,
    duration_ms: entry.durationMs,
  };
  if (entry.alias !== undefined) mapped.alias = entry.alias;
  if (entry.parentId !== undefined) mapped.parent_id = entry.parentId;
  if (entry.model !== undefined) mapped.model = entry.model;
  if (entry.terminalReason !== undefined) mapped.terminal_reason = entry.terminalReason;
  return mapped;
}

export function createScopedSubagentTreeTool(context: ScopedSubagentTreeContext): ToolDefinition {
  return defineTool({
    name: SUBAGENT_TREE_TOOL_NAME,
    label: "List subagent tree",
    description:
      "Read-only tree of agents under your root session: /root, live peers, and your own position (marked <- you). Never shows results.",
    promptSnippet: "Inspect live peers and your tree position",
    parameters: hostParams(
      obj({
        status: opt(
          oneOf(["all", "active", "terminal"], {
            description: "Which records to list. Default: all.",
          }),
        ),
      }),
    ),
    execute: (_toolCallId, params) =>
      promiseFrom(() => {
        const view = buildSubagentTree(
          scopedTreeRecords(context.manager.listAgents(), context.agentId),
          { status: params.status, selfId: context.agentId },
        );
        const text = view.kind === "ok" ? view.text : `Agent not found: "${view.ref}".`;
        const agents = view.kind === "ok" ? view.entries.map(toScopedAgentEntry) : [];
        return { content: [{ type: "text" as const, text }], details: { agents } };
      }),
  });
}

export function countFailedDescendants(records: readonly AgentRecord[]): number {
  return records.filter(
    (record) => record.parentAgentId !== undefined && isTerminalFailureStatus(record.status),
  ).length;
}

function displayName(record: AgentRecord): string {
  return record.alias ?? record.handle ?? record.id;
}

export function formatDescendantFailure(
  record: AgentRecord,
  parent: AgentRecord | undefined,
): string {
  const owner = parent === undefined ? (record.parentAgentId ?? "unknown") : displayName(parent);
  const reason = terminalReason(record) ?? record.status;
  return `Descendant ${displayName(record)} (owner ${owner}, depth ${record.depth ?? 1}) failed: ${reason}`;
}

export class DescendantFailureReporter {
  private readonly reported = new Set<string>();

  report(record: AgentRecord, parent: AgentRecord | undefined): string | undefined {
    if (record.parentAgentId === undefined || !isTerminalFailureStatus(record.status)) {
      return undefined;
    }
    const key = `${record.id}:${record.terminalResultGeneration ?? record.resultGeneration ?? 1}`;
    if (this.reported.has(key)) return undefined;
    this.reported.add(key);
    return formatDescendantFailure(record, parent);
  }
}
export function formatDormantSection(
  snapshots: readonly JournalAgentSnapshot[],
  filter: TreeStatusFilter,
): string | undefined {
  if (filter === "active" || snapshots.length === 0) return undefined;
  const lines = snapshots.map((snapshot) => {
    const parts = [
      snapshot.handle === undefined ? snapshot.id : `${snapshot.id} (@${snapshot.handle})`,
      snapshot.type,
      `saved status=${snapshot.status}`,
    ];
    const step = snapshot.options.workflowStepId;
    if (snapshot.options.workflowId !== undefined) {
      parts.push(`workflow=${snapshot.options.workflowId}${step === undefined ? "" : `/${step}`}`);
    }
    if (snapshot.stoppedEpoch !== undefined) {
      parts.push(`stopped by /stop epoch ${snapshot.stoppedEpoch}; /resume-work continues it`);
    }
    if (snapshot.parentAgentId !== undefined) parts.push(`parent=${snapshot.parentAgentId}`);
    return `- ${parts.join(" | ")}`;
  });
  return `Saved, not running in this runtime (${snapshots.length}):\n${lines.join("\n")}`;
}
