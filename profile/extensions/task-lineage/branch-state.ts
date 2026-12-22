import { parseJsonValue } from "@choco-pi/shared/json";
import { createReadStream } from "node:fs";
import path from "node:path";
import type {
  AgentEndEvent,
  ExtensionAPI,
  InputEvent,
  SessionEntry,
  ToolCallEvent,
  ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import { isBoolean, isString, type RuntimeValue } from "../lib/runtime-values.ts";
import {
  TASK_BOUNDARY_CUSTOM_TYPE,
  TASK_OUTCOME_CUSTOM_TYPE,
  TASK_PARTICIPANT_CUSTOM_TYPE,
  createParticipantSpawnRecord,
  type FindingCounts,
  type LineagePurpose,
  type LineageRole,
  type ParticipantSpawnRecord,
  type TaskSessionSnapshot,
  type TerminalOutcome,
  type WorkflowKind,
} from "./store.ts";

export const INDEX_DIRECTORY = ".task-lineage";
const MAX_LINE_BYTES = 1024 * 1024;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/u;
export const TASK_RESOURCE_CUSTOM_TYPE = "choco-pi:task-lineage:resource";
export const TASK_WORKFLOW_CUSTOM_TYPE = "choco-pi:task-lineage:workflow";
export const WORKFLOW_SKILL_PATH =
  /(?:^|[\\/])skills[\\/](task|task-inline|task-hotfix|task-dynamic)[\\/]SKILL\.md$/u;
export const WORKFLOW_SKILL_COMMAND =
  /^\/skill:(task|task-inline|task-hotfix|task-dynamic)(?:\s|$)/u;
export const TASK_INDEX_STATUS_CUSTOM_TYPE = "choco-pi:task-state:resource";
const REVIEW_FINDING_CUSTOM_TYPES = new Set([
  "choco-pi:review-finding",
  "choco-pi:review-agent:finding",
]);

export type StructuralValue =
  | boolean
  | number
  | string
  | null
  | StructuralObject
  | StructuralValue[];
export type StructuralObject = { [key: string]: StructuralValue };
export type AppendEntry = ExtensionAPI["appendEntry"];
export type IndexFailureReason =
  | "audit-listing-truncated"
  | "root-session-unavailable"
  | "task-start-unavailable"
  | "summary-lock-timeout";

export type ParentTask = {
  taskId: string;
  rootSessionId: string;
  startedAt: string;
};

export type ParentState = {
  parentSessionId: string;
  activeTask?: ParentTask;
  participants?: ParticipantSpawnRecord[];
};

export type ActiveTask = ParentTask & {
  toolCallId: string;
  role: LineageRole;
  purpose: LineagePurpose;
  auditWorker: boolean;
  participantKey: string;
  retryCount: number;
  outcome: TerminalOutcome;
  terminalized: boolean;
  root: boolean;
  workflowKind?: WorkflowKind | undefined;
  workflowKindChanges?: number | undefined;
};

export type PendingResource = {
  toolCallId: string;
  role: LineageRole;
  purpose: LineagePurpose;
  reviewRevision?: string;
  auditWorker: boolean;
};

export type HostState = {
  generation: number;
  sessionId: string;
  projectSessionDirectory: string;
  sessionFile: string;
  parentSessionId: string | null;
  root: boolean;
  startupFallback: boolean;
  inputSource?: InputEvent["source"];
  inputWorkflowKind?: WorkflowKind;
  active?: ActiveTask;
  pendingSessionCreates: Map<string, PendingResource>;
  retryCount: number;
  recordedSnapshot?: { taskId: string; snapshot: TaskSessionSnapshot };
};

type ChildClassification = {
  role: LineageRole;
  purpose: LineagePurpose;
};

type StructuralCustomRecord = {
  customType: string;
  data: StructuralObject;
};

function isStructuralObject(value: RuntimeValue): value is StructuralObject {
  return value !== null && Object(value) === value && !Array.isArray(value);
}

function isObject(value: StructuralValue): value is StructuralObject {
  return value !== null && Object(value) === value && !Array.isArray(value);
}

export function safeId(value: StructuralValue | undefined): string | undefined {
  if (value === undefined || !isString(value) || !SAFE_ID.test(value)) return undefined;
  if (/(?:credential|secret|password|token|api[-_]?key)/iu.test(value)) return undefined;
  return value;
}

function safeRevision(value: StructuralValue | undefined): string | undefined {
  if (value === undefined || !isString(value)) return undefined;
  if (/^(?:[0-9a-f]{7,40}|[0-9a-f]{64})$/iu.test(value)) return value;
  if (
    /^refs\/(?:heads|tags|remotes)\/[A-Za-z0-9][A-Za-z0-9._/-]*$/u.test(value) &&
    !value.includes("..") &&
    !value.includes("//") &&
    !value.endsWith(".") &&
    !value.endsWith("/")
  )
    return value;
  return undefined;
}

function safeTimestamp(value: StructuralValue | undefined): string | undefined {
  if (value === undefined || !isString(value)) return undefined;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) ? new Date(milliseconds).toISOString() : undefined;
}

export function indexFailureReason(error: RuntimeValue): IndexFailureReason | undefined {
  if (!(error instanceof Error) || error.name !== "TaskLineageOperationalError") return undefined;
  if (!("code" in error) || !isString(error.code)) return undefined;
  if (
    error.code === "audit-listing-truncated" ||
    error.code === "root-session-unavailable" ||
    error.code === "task-start-unavailable" ||
    error.code === "summary-lock-timeout"
  )
    return error.code;
  return undefined;
}

function terminalOutcome(value: StructuralValue | undefined): TerminalOutcome | undefined {
  if (
    value === "completed" ||
    value === "failed" ||
    value === "cancelled" ||
    value === "partial" ||
    value === "archived"
  ) {
    return value;
  }
  return undefined;
}

function controlledRole(value: StructuralValue | undefined): LineageRole | undefined {
  if (
    value === "root" ||
    value === "implementation" ||
    value === "review" ||
    value === "e2e" ||
    value === "independent"
  )
    return value;
  return undefined;
}

function controlledPurpose(value: StructuralValue | undefined): LineagePurpose | undefined {
  if (
    value === "implementation" ||
    value === "review" ||
    value === "e2e" ||
    value === "audit" ||
    value === "coordination"
  )
    return value;
  return undefined;
}

export function childClassification(sessionName: string | undefined): ChildClassification {
  const prefix = sessionName?.trim().toLowerCase().split(/[-_:]/u, 1)[0];
  if (prefix === "reviewer" || prefix === "review") return { role: "review", purpose: "review" };
  if (prefix === "e2e") return { role: "e2e", purpose: "e2e" };
  if (
    prefix === "implementer" ||
    prefix === "planner" ||
    prefix === "explore" ||
    prefix === "general" ||
    prefix === "handoff"
  ) {
    return { role: "implementation", purpose: "implementation" };
  }
  return { role: "independent", purpose: "coordination" };
}

function workflowSkillName(name: string | undefined): WorkflowKind | undefined {
  if (
    name === "task" ||
    name === "task-inline" ||
    name === "task-hotfix" ||
    name === "task-dynamic"
  )
    return name;
  return undefined;
}

export function workflowMatch(
  value: string | undefined,
  pattern: RegExp,
): WorkflowKind | undefined {
  return value === undefined ? undefined : workflowSkillName(pattern.exec(value)?.[1]);
}

export function selectedInput(event: ToolCallEvent, key: string): StructuralValue | undefined {
  const input: RuntimeValue = event.input;
  if (!isStructuralObject(input)) return undefined;
  const value = input[key];
  if (value === undefined) return undefined;
  return structuredClone(value);
}

function customRecord(entry: SessionEntry): StructuralCustomRecord | undefined {
  if (entry.type !== "custom") return undefined;
  const candidate = entry.data;
  if (!isStructuralObject(candidate)) return undefined;
  return { customType: entry.customType, data: candidate };
}

export function resourceClassification(event: ToolCallEvent): PendingResource | undefined {
  const input: StructuralObject = {};
  for (const key of [
    "role",
    "purpose",
    "subagent_type",
    "auditWorker",
    "audit_worker",
    "reviewRevision",
    "review_revision",
  ]) {
    const selected = selectedInput(event, key);
    if (selected !== undefined) input[key] = selected;
  }
  const toolName = event.toolName;
  const toolCallId = safeId(event.toolCallId);
  if (!toolCallId) return undefined;
  const explicitRole = controlledRole(input.role);
  const explicitPurpose = controlledPurpose(input.purpose);
  let role: LineageRole = explicitRole ?? "independent";
  let purpose: LineagePurpose = explicitPurpose ?? "coordination";
  if (toolName === "Agent") {
    if (input.subagent_type === "reviewer") {
      role = "review";
      purpose = "review";
    } else {
      role = explicitRole ?? "implementation";
      purpose = explicitPurpose ?? "implementation";
    }
  }
  const resource: PendingResource = {
    toolCallId,
    role,
    purpose,
    auditWorker: input.auditWorker === true || input.audit_worker === true,
  };
  const reviewRevision = safeRevision(input.reviewRevision ?? input.review_revision);
  if (reviewRevision) resource.reviewRevision = reviewRevision;
  return resource;
}

export function appendSpawn(
  appendEntry: AppendEntry,
  active: ActiveTask,
  resource: PendingResource,
  linkedSessionId?: string,
): void {
  const input: Omit<ParticipantSpawnRecord, "schemaVersion" | "event"> = {
    taskId: active.taskId,
    toolCallId: resource.toolCallId,
    role: resource.role,
    purpose: resource.purpose,
    auditWorker: resource.auditWorker,
  };
  if (resource.reviewRevision) input.reviewRevision = resource.reviewRevision;
  if (linkedSessionId) input.linkedSessionId = linkedSessionId;
  appendEntry(TASK_PARTICIPANT_CUSTOM_TYPE, createParticipantSpawnRecord(input));
}

function emptyFindings(): FindingCounts {
  return { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
}

const SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;

function opensTaskWindow(record: StructuralCustomRecord, taskId: string): boolean {
  const { customType, data } = record;
  if (data.taskId !== taskId || data.event !== "start") return false;
  return customType === TASK_BOUNDARY_CUSTOM_TYPE || customType === TASK_PARTICIPANT_CUSTOM_TYPE;
}

function taskWindowStart(entries: readonly SessionEntry[], taskId: string): number {
  let taskWindow = -1;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const record = entry ? customRecord(entry) : undefined;
    if (record && opensTaskWindow(record, taskId)) taskWindow = index;
  }
  return taskWindow;
}

function findingSeverity(
  record: StructuralCustomRecord,
  taskId: string,
): keyof FindingCounts | undefined {
  if (!REVIEW_FINDING_CUSTOM_TYPES.has(record.customType)) return undefined;
  const { data } = record;
  if (data.schemaVersion !== 1 || data.taskId !== taskId) return undefined;
  return SEVERITIES.find((severity) => severity === data.severity);
}

export function addFindingMarkers(
  entries: readonly SessionEntry[],
  active: ActiveTask,
): FindingCounts {
  const findings = emptyFindings();
  for (
    let index = taskWindowStart(entries, active.taskId) + 1;
    index < entries.length;
    index += 1
  ) {
    const entry = entries[index];
    const record = entry ? customRecord(entry) : undefined;
    const severity = record ? findingSeverity(record, active.taskId) : undefined;
    if (severity) findings[severity] += 1;
  }
  return findings;
}

export function stopOutcome(event: AgentEndEvent): TerminalOutcome {
  for (let index = event.messages.length - 1; index >= 0; index -= 1) {
    const message = event.messages[index];
    if (message?.role !== "assistant") continue;
    if (message.stopReason === "stop") return "completed";
    if (message.stopReason === "error") return "failed";
    if (message.stopReason === "aborted") return "cancelled";
    return "partial";
  }
  return "partial";
}

export function resultSessionId(event: ToolResultEvent): string | undefined {
  const details = event.details;
  if (!isStructuralObject(details)) return undefined;
  return safeId(
    details.sessionId ?? details.session_id ?? details.childSessionId ?? details.agentId,
  );
}

export function sessionNameAgentId(sessionName: string | undefined): string | undefined {
  if (!sessionName) return undefined;
  const separator = sessionName.lastIndexOf("#");
  return separator < 0 ? undefined : safeId(sessionName.slice(separator + 1));
}

type BranchRecordKind =
  | "archive"
  | "terminal"
  | "workflow"
  | "root-start"
  | "participant-start"
  | "retry";

type BranchScan = {
  sessionId: string;
  archived: Set<string>;
  terminal: Set<string>;
  latest: ActiveTask | undefined;
};

const BRANCH_RECORD_KINDS: ReadonlyMap<string, ReadonlyMap<string, BranchRecordKind>> = new Map([
  [
    TASK_BOUNDARY_CUSTOM_TYPE,
    new Map<string, BranchRecordKind>([
      ["archive", "archive"],
      ["start", "root-start"],
    ]),
  ],
  [TASK_OUTCOME_CUSTOM_TYPE, new Map<string, BranchRecordKind>([["terminal", "terminal"]])],
  [
    TASK_PARTICIPANT_CUSTOM_TYPE,
    new Map<string, BranchRecordKind>([
      ["start", "participant-start"],
      ["retry", "retry"],
    ]),
  ],
]);

function branchRecordKind(record: StructuralCustomRecord): BranchRecordKind | undefined {
  if (record.customType === TASK_WORKFLOW_CUSTOM_TYPE) return "workflow";
  const event = record.data.event;
  if (!isString(event)) return undefined;
  return BRANCH_RECORD_KINDS.get(record.customType)?.get(event);
}

function recordedWorkflowKind(data: StructuralObject): WorkflowKind | undefined {
  return workflowSkillName(isString(data.workflowKind) ? data.workflowKind : undefined);
}

function applyWorkflowRecord(scan: BranchScan, taskId: string, data: StructuralObject): void {
  const kind = recordedWorkflowKind(data);
  const { latest } = scan;
  if (latest?.taskId !== taskId || !kind) return;
  latest.workflowKind = kind;
  const changes = Number(data.workflowKindChanges);
  if (Number.isSafeInteger(changes) && changes > 0) latest.workflowKindChanges = changes;
}

function rootStartTask(
  taskId: string,
  data: StructuralObject,
  sessionId: string,
): ActiveTask | undefined {
  const rootSessionId = safeId(data.rootSessionId);
  const startedAtValue = data.startedAt;
  const startedAt = isString(startedAtValue) ? startedAtValue : undefined;
  if (!rootSessionId || !startedAt) return undefined;
  return {
    taskId,
    rootSessionId,
    toolCallId: rootSessionId,
    participantKey: sessionId,
    role: "root",
    purpose: "coordination",
    auditWorker: false,
    startedAt,
    retryCount: 0,
    outcome: "partial",
    terminalized: false,
    root: true,
    workflowKind: recordedWorkflowKind(data),
  };
}

function participantStartTask(
  taskId: string,
  data: StructuralObject,
  sessionId: string,
  startedAt: string,
): ActiveTask | undefined {
  const toolCallId = safeId(data.toolCallId);
  const role = controlledRole(data.role);
  const purpose = controlledPurpose(data.purpose);
  if (!toolCallId || !role || !purpose) return undefined;
  return {
    taskId,
    rootSessionId: "unknown-root",
    toolCallId,
    participantKey: sessionId,
    role,
    purpose,
    auditWorker: data.auditWorker === true,
    startedAt,
    retryCount: 0,
    outcome: "partial",
    terminalized: false,
    root: false,
  };
}

function applyRetryRecord(scan: BranchScan, taskId: string, data: StructuralObject): void {
  const { latest } = scan;
  if (latest?.taskId !== taskId) return;
  const retryCount = Number(data.retryCount);
  latest.retryCount =
    Number.isSafeInteger(retryCount) && retryCount >= 0
      ? Math.max(latest.retryCount, retryCount)
      : latest.retryCount + 1;
}

function applyBranchEntry(scan: BranchScan, entry: SessionEntry): void {
  const record = customRecord(entry);
  if (!record) return;
  const { data } = record;
  const taskId = safeId(data.taskId);
  if (!taskId) return;
  switch (branchRecordKind(record)) {
    case "archive":
      scan.archived.add(taskId);
      return;
    case "terminal": {
      const participantKey = safeId(data.participantKey);
      if (participantKey) scan.terminal.add(`${taskId}:${participantKey}`);
      return;
    }
    case "workflow":
      applyWorkflowRecord(scan, taskId, data);
      return;
    case "root-start":
      scan.latest = rootStartTask(taskId, data, scan.sessionId) ?? scan.latest;
      return;
    case "participant-start":
      scan.latest =
        participantStartTask(taskId, data, scan.sessionId, entry.timestamp) ?? scan.latest;
      return;
    case "retry":
      applyRetryRecord(scan, taskId, data);
      return;
    case undefined:
      return;
  }
}

export function currentActiveFromBranch(
  entries: readonly SessionEntry[],
  sessionId: string,
): ActiveTask | undefined {
  const scan: BranchScan = {
    sessionId,
    archived: new Set<string>(),
    terminal: new Set<string>(),
    latest: undefined,
  };
  for (const entry of entries) applyBranchEntry(scan, entry);
  const { latest } = scan;
  if (
    !latest ||
    scan.archived.has(latest.taskId) ||
    scan.terminal.has(`${latest.taskId}:${sessionId}`)
  )
    return undefined;
  return latest;
}

type ParentScan = {
  archived: Set<string>;
  parentSessionId: string | undefined;
  activeTask: ParentTask | undefined;
  participants: ParticipantSpawnRecord[];
};

type TextLineAssembly = { buffered: string; discarding: boolean };

function parsedJsonLine(line: string): StructuralValue | undefined {
  try {
    return parseJsonValue(line);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function spawnedParticipant(
  data: StructuralObject,
  taskId: string,
): ParticipantSpawnRecord | undefined {
  const toolCallId = safeId(data.toolCallId);
  const role = controlledRole(data.role);
  const purpose = controlledPurpose(data.purpose);
  const linkedSessionId = safeId(data.linkedSessionId);
  const reviewRevision = safeRevision(data.reviewRevision);
  if (!toolCallId || !role || !purpose || !linkedSessionId) return undefined;
  if (data.reviewRevision !== undefined && !reviewRevision) return undefined;
  if (!isBoolean(data.auditWorker)) return undefined;
  const participant: ParticipantSpawnRecord = {
    schemaVersion: 1,
    event: "spawn",
    taskId,
    toolCallId,
    role,
    purpose,
    linkedSessionId,
    auditWorker: data.auditWorker,
  };
  if (reviewRevision) participant.reviewRevision = reviewRevision;
  return participant;
}

function isRecordedArchive(data: StructuralObject): boolean {
  return (
    data.schemaVersion === 1 &&
    data.event === "archive" &&
    safeTimestamp(data.archivedAt) !== undefined &&
    terminalOutcome(data.outcome) !== undefined
  );
}

function recordedStart(data: StructuralObject, taskId: string): ParentTask | undefined {
  const rootSessionId = safeId(data.rootSessionId);
  const startedAt = safeTimestamp(data.startedAt);
  if (data.schemaVersion !== 1 || !rootSessionId || !startedAt) return undefined;
  if (!controlledRole(data.role) || !controlledPurpose(data.purpose)) return undefined;
  return { taskId, rootSessionId, startedAt };
}

function applyParentBoundary(scan: ParentScan, data: StructuralObject, taskId: string): void {
  if (isRecordedArchive(data)) {
    scan.archived.add(taskId);
    return;
  }
  if (data.event !== "start") return;
  scan.activeTask = recordedStart(data, taskId) ?? scan.activeTask;
}

function consumeParentLine(scan: ParentScan, line: string): void {
  if (Buffer.byteLength(line) > MAX_LINE_BYTES) return;
  const parsed = parsedJsonLine(line);
  if (parsed === undefined || !isObject(parsed)) return;
  if (parsed.type === "session") {
    if (safeTimestamp(parsed.timestamp)) scan.parentSessionId ??= safeId(parsed.id);
    return;
  }
  if (parsed.type !== "custom" || !isObject(parsed.data)) return;
  const data = parsed.data;
  const taskId = safeId(data.taskId);
  if (!taskId) return;
  if (
    parsed.customType === TASK_PARTICIPANT_CUSTOM_TYPE &&
    data.schemaVersion === 1 &&
    data.event === "spawn"
  ) {
    const participant = spawnedParticipant(data, taskId);
    if (participant) scan.participants.push(participant);
    return;
  }
  if (parsed.customType === TASK_BOUNDARY_CUSTOM_TYPE) applyParentBoundary(scan, data, taskId);
}

function appendTextPiece(assembly: TextLineAssembly, piece: string): void {
  if (assembly.discarding) return;
  if (Buffer.byteLength(assembly.buffered) + Buffer.byteLength(piece) <= MAX_LINE_BYTES) {
    assembly.buffered += piece;
    return;
  }
  assembly.buffered = "";
  assembly.discarding = true;
}

function consumeTextChunk(
  assembly: TextLineAssembly,
  chunk: string,
  consume: (line: string) => void,
): void {
  let rest = chunk;
  while (rest.length > 0) {
    const newline = rest.indexOf("\n");
    appendTextPiece(assembly, newline < 0 ? rest : rest.slice(0, newline));
    if (newline < 0) return;
    if (!assembly.discarding && assembly.buffered.length > 0) consume(assembly.buffered);
    assembly.buffered = "";
    assembly.discarding = false;
    rest = rest.slice(newline + 1);
  }
}

function parentStateOf(scan: ParentScan): ParentState | undefined {
  if (!scan.parentSessionId) return undefined;
  const parent: ParentState = { parentSessionId: scan.parentSessionId };
  const { activeTask } = scan;
  if (activeTask && !scan.archived.has(activeTask.taskId)) {
    parent.activeTask = activeTask;
    parent.participants = scan.participants.filter(
      (participant) => participant.taskId === activeTask.taskId,
    );
  }
  return parent;
}

export async function readParentState(parentSessionFile: string): Promise<ParentState | undefined> {
  const stablePath = path.resolve(parentSessionFile);
  const stream = createReadStream(stablePath, { encoding: "utf8" });
  const scan: ParentScan = {
    archived: new Set<string>(),
    parentSessionId: undefined,
    activeTask: undefined,
    participants: [],
  };
  const assembly: TextLineAssembly = { buffered: "", discarding: false };
  const consume = (line: string): void => {
    consumeParentLine(scan, line);
  };
  try {
    for await (const rawChunk of stream) consumeTextChunk(assembly, String(rawChunk), consume);
    if (!assembly.discarding && assembly.buffered.length > 0) consume(assembly.buffered);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  } finally {
    stream.destroy();
  }
  return parentStateOf(scan);
}
