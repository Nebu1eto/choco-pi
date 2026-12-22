import { randomUUID } from "node:crypto";
import path from "node:path";
import type {
  AgentEndEvent,
  ExtensionAPI,
  ExtensionContext,
  ExtensionFactory,
  InputEvent,
  MessageStartEvent,
  SessionShutdownEvent,
  SessionStartEvent,
  ToolCallEvent,
  ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import { isStaleContextError } from "./lib/lifecycle.ts";
import { isString } from "./lib/runtime-values.ts";
import {
  addFindingMarkers,
  appendSpawn,
  childClassification,
  currentActiveFromBranch,
  INDEX_DIRECTORY,
  indexFailureReason,
  readParentState,
  resourceClassification,
  resultSessionId,
  safeId,
  selectedInput,
  sessionNameAgentId,
  stopOutcome,
  TASK_INDEX_STATUS_CUSTOM_TYPE,
  TASK_RESOURCE_CUSTOM_TYPE,
  TASK_WORKFLOW_CUSTOM_TYPE,
  WORKFLOW_SKILL_COMMAND,
  WORKFLOW_SKILL_PATH,
  workflowMatch,
  type ActiveTask,
  type AppendEntry,
  type HostState,
  type IndexFailureReason,
  type ParentState,
  type StructuralObject,
} from "./task-lineage/branch-state.ts";
import {
  TASK_BOUNDARY_CUSTOM_TYPE,
  TASK_OUTCOME_CUSTOM_TYPE,
  TASK_PARTICIPANT_CUSTOM_TYPE,
  auditTaskLineage,
  createParticipantRetryRecord,
  createParticipantStartRecord,
  createTaskArchiveRecord,
  createTaskOutcomeRecord,
  createTaskStartRecord,
  sessionSnapshotSince,
  snapshotProjectSessions,
  writeTaskSummary,
  type FindingCounts,
  type TaskLineageSummary,
  type TaskSessionSnapshot,
  type TerminalOutcome,
  type WorkflowKind,
} from "./task-lineage/store.ts";

export type { ParentState } from "./task-lineage/branch-state.ts";

export type TaskLineageDependencies = {
  now(): string;
  createTaskId(): string;
  snapshotProjectSessions(
    directory: string,
    capturedAt: string,
    sessionFile: string,
  ): Promise<TaskSessionSnapshot>;
  auditTaskLineage(options: {
    projectSessionDirectory: string;
    sessionFile: string;
    taskId: string;
    rootSessionId: string;
    updatedAt?: string;
  }): Promise<TaskLineageSummary>;
  writeTaskSummary(indexDirectory: string, summary: TaskLineageSummary): Promise<string>;
  readParentState(parentSessionFile: string): Promise<ParentState | undefined>;
};

const defaults: TaskLineageDependencies = {
  now: () => new Date().toISOString(),
  createTaskId: () => `task-${randomUUID()}`,
  snapshotProjectSessions,
  auditTaskLineage,
  writeTaskSummary,
  readParentState,
};

type SummaryRequest = {
  taskId: string;
  rootSessionId: string;
  directory: string;
  sessionFile: string;
  updatedAt: string;
};

type IndexStatus = "available" | "stale" | "unavailable";

type LinkedParticipant = NonNullable<ParentState["participants"]>[number];

function isRootPromptSource(state: HostState): boolean {
  return (
    state.inputSource === "interactive" ||
    state.inputSource === "rpc" ||
    (state.inputSource === undefined && state.startupFallback)
  );
}

function rootTask(
  taskId: string,
  sessionId: string,
  startedAt: string,
  workflowKind: WorkflowKind | undefined,
): ActiveTask {
  return {
    taskId,
    rootSessionId: sessionId,
    toolCallId: sessionId,
    participantKey: sessionId,
    role: "root",
    purpose: "coordination",
    auditWorker: false,
    startedAt,
    retryCount: 0,
    outcome: "partial",
    terminalized: false,
    root: true,
    workflowKind,
  };
}

function linkedParticipantFor(
  parent: ParentState,
  sessionId: string,
  sessionName: string | undefined,
): LinkedParticipant | undefined {
  const agentId = sessionNameAgentId(sessionName);
  return parent.participants?.find(
    (participant) =>
      participant.linkedSessionId === sessionId || participant.linkedSessionId === agentId,
  );
}

function isSessionSpawnTool(toolName: string): boolean {
  return toolName === "Agent" || toolName === "session_create" || toolName === "session_send";
}

class TaskLineageRuntime {
  private readonly pi: ExtensionAPI;
  private readonly dependencies: TaskLineageDependencies;
  private generation = 0;
  private host: HostState | undefined;

  constructor(pi: ExtensionAPI, dependencies: TaskLineageDependencies) {
    this.pi = pi;
    this.dependencies = dependencies;
  }

  private isOwner(candidate: HostState): boolean {
    return this.host === candidate && this.generation === candidate.generation;
  }

  private readonly appendCustomEntry: AppendEntry = (customType, data) => {
    this.pi.appendEntry(customType, data);
  };

  private recordWorkflowKind(active: ActiveTask, kind: WorkflowKind): void {
    if (active.workflowKind === kind) return;
    if (active.workflowKind === undefined) active.workflowKind = kind;
    else active.workflowKindChanges = (active.workflowKindChanges ?? 0) + 1;
    this.pi.appendEntry(TASK_WORKFLOW_CUSTOM_TYPE, {
      schemaVersion: 1,
      taskId: active.taskId,
      workflowKind: active.workflowKind,
      workflowKindChanges: active.workflowKindChanges ?? 0,
    });
  }

  private terminalize(
    state: HostState,
    outcome: TerminalOutcome,
    findings: FindingCounts,
  ): SummaryRequest | undefined {
    const active = state.active;
    if (!active || active.terminalized) return undefined;
    active.terminalized = true;
    const finishedAt = this.dependencies.now();
    const durationMs = Math.max(0, Date.parse(finishedAt) - Date.parse(active.startedAt));
    this.pi.appendEntry(
      TASK_OUTCOME_CUSTOM_TYPE,
      createTaskOutcomeRecord({
        taskId: active.taskId,
        participantKey: active.participantKey,
        outcome,
        finishedAt,
        durationMs: Number.isFinite(durationMs) ? durationMs : 0,
        retryCount: active.retryCount,
        findings,
      }),
    );
    if (!active.root) return undefined;
    this.pi.appendEntry(
      TASK_BOUNDARY_CUSTOM_TYPE,
      createTaskArchiveRecord(active.taskId, finishedAt, outcome, {
        workflowKind: active.workflowKind ?? "none",
        workflowKindChanges: active.workflowKindChanges,
      }),
    );
    return {
      taskId: active.taskId,
      rootSessionId: active.rootSessionId,
      directory: state.projectSessionDirectory,
      sessionFile: state.sessionFile,
      updatedAt: finishedAt,
    };
  }

  private appendIndexState(
    request: SummaryRequest,
    owner: HostState | undefined,
    status: IndexStatus,
    reason?: IndexFailureReason,
  ): void {
    if (!owner || !this.isOwner(owner)) return;
    const data = {
      schemaVersion: 1,
      taskId: request.taskId,
      resource: "summary-index",
      status,
      updatedAt: request.updatedAt,
    } satisfies StructuralObject;
    this.pi.appendEntry(
      TASK_INDEX_STATUS_CUSTOM_TYPE,
      reason === undefined ? data : { ...data, reason },
    );
  }

  private async auditAndWrite(request: SummaryRequest, owner?: HostState): Promise<void> {
    let summary: TaskLineageSummary;
    try {
      summary = await this.dependencies.auditTaskLineage({
        projectSessionDirectory: request.directory,
        sessionFile: request.sessionFile,
        taskId: request.taskId,
        rootSessionId: request.rootSessionId,
        updatedAt: request.updatedAt,
      });
    } catch (error) {
      if (isStaleContextError(error)) return;
      const reason = indexFailureReason(error);
      if (!reason) throw error;
      this.appendIndexState(request, owner, "unavailable", reason);
      return;
    }
    try {
      await this.dependencies.writeTaskSummary(
        path.join(request.directory, INDEX_DIRECTORY),
        summary,
      );
    } catch (error) {
      if (isStaleContextError(error)) return;
      const reason = indexFailureReason(error);
      if (!reason) throw error;
      const status = reason === "summary-lock-timeout" ? "stale" : "unavailable";
      this.appendIndexState(request, owner, status, reason);
      return;
    }
    this.appendIndexState(request, owner, "available");
  }

  private hostStateFor(
    event: SessionStartEvent,
    sessionId: string,
    sessionFile: string,
    ctx: ExtensionContext,
  ): HostState {
    const state: HostState = {
      generation: this.generation,
      sessionId,
      projectSessionDirectory: path.resolve(ctx.sessionManager.getSessionDir()),
      sessionFile: path.resolve(sessionFile),
      parentSessionId: null,
      root: true,
      startupFallback: event.reason === "startup",
      pendingSessionCreates: new Map(),
      retryCount: 0,
    };
    const reconstructed = currentActiveFromBranch(ctx.sessionManager.getBranch(), sessionId);
    if (reconstructed) {
      state.active = reconstructed;
      state.root = reconstructed.root;
      state.retryCount = reconstructed.retryCount;
    }
    return state;
  }

  private joinParentTask(
    owner: HostState,
    inherited: NonNullable<ParentState["activeTask"]>,
    linkedParticipant: LinkedParticipant | undefined,
    sessionName: string | undefined,
  ): void {
    const { sessionId } = owner;
    const classification = linkedParticipant ?? childClassification(sessionName);
    const participant = {
      taskId: inherited.taskId,
      toolCallId: linkedParticipant?.toolCallId ?? sessionId,
      role: classification.role,
      purpose: classification.purpose,
      auditWorker: linkedParticipant?.auditWorker ?? false,
    };
    const active: ActiveTask = {
      ...inherited,
      toolCallId: participant.toolCallId,
      role: participant.role,
      purpose: participant.purpose,
      auditWorker: participant.auditWorker,
      participantKey: sessionId,
      retryCount: 0,
      outcome: "partial",
      terminalized: false,
      root: false,
    };
    const reviewRevision = linkedParticipant?.reviewRevision;
    const participantRecord = reviewRevision ? { ...participant, reviewRevision } : participant;
    this.pi.appendEntry(
      TASK_PARTICIPANT_CUSTOM_TYPE,
      createParticipantStartRecord(participantRecord),
    );
    if (!this.isOwner(owner)) return;
    owner.active = active;
    owner.root = false;
  }

  private async adoptParentState(
    owner: HostState,
    parentSession: string,
    sessionName: string | undefined,
  ): Promise<void> {
    const parent = await this.dependencies.readParentState(path.resolve(parentSession));
    if (!this.isOwner(owner) || !parent) return;
    owner.parentSessionId = parent.parentSessionId;
    const inherited = parent.activeTask;
    if (!inherited) {
      owner.root = true;
      return;
    }
    const linkedParticipant = linkedParticipantFor(parent, owner.sessionId, sessionName);
    this.joinParentTask(owner, inherited, linkedParticipant, sessionName);
  }

  async sessionStart(event: SessionStartEvent, ctx: ExtensionContext): Promise<void> {
    this.generation += 1;
    const sessionId = safeId(ctx.sessionManager.getSessionId());
    const sessionFile = ctx.sessionManager.getSessionFile();
    const header = ctx.sessionManager.getHeader();
    const sessionName = ctx.sessionManager.getSessionName();
    if (!sessionId || !sessionFile) {
      this.host = undefined;
      return;
    }
    const state = this.hostStateFor(event, sessionId, sessionFile, ctx);
    this.host = state;
    if (state.active || !header?.parentSession) return;
    await this.adoptParentState(state, header.parentSession, sessionName);
  }

  input(event: InputEvent): void {
    const { host } = this;
    if (!host) return;
    host.inputSource = event.source;
    host.inputWorkflowKind = workflowMatch(event.text, WORKFLOW_SKILL_COMMAND);
    if (event.source === "extension") host.startupFallback = false;
  }

  private async startRootTask(
    owner: HostState,
    inputKind: WorkflowKind | undefined,
  ): Promise<void> {
    const { sessionId, projectSessionDirectory, sessionFile, parentSessionId } = owner;
    const taskId = safeId(this.dependencies.createTaskId());
    const startedAt = this.dependencies.now();
    if (!taskId) throw new TypeError("task ID generator returned an unsafe identifier");
    const snapshot = await this.dependencies.snapshotProjectSessions(
      projectSessionDirectory,
      startedAt,
      sessionFile,
    );
    if (!this.isOwner(owner)) return;
    this.pi.appendEntry(
      TASK_BOUNDARY_CUSTOM_TYPE,
      createTaskStartRecord({
        taskId,
        rootSessionId: sessionId,
        parentSessionId,
        role: "root",
        purpose: "coordination",
        workflowKind: inputKind,
        startedAt,
        snapshot: sessionSnapshotSince(owner.recordedSnapshot, snapshot),
      }),
    );
    if (!this.isOwner(owner)) return;
    owner.recordedSnapshot = { taskId, snapshot };
    owner.retryCount = 0;
    owner.active = rootTask(taskId, sessionId, startedAt, inputKind);
  }

  async messageStart(event: MessageStartEvent): Promise<void> {
    if (event.message.role !== "user") return;
    const state = this.host;
    if (!state) return;
    if (!state.root || state.active) {
      state.inputSource = undefined;
      return;
    }
    const permitted = isRootPromptSource(state);
    state.inputSource = undefined;
    const inputKind = state.inputWorkflowKind;
    state.inputWorkflowKind = undefined;
    state.startupFallback = false;
    if (!permitted) return;
    await this.startRootTask(state, inputKind);
  }

  private recordWorkflowRead(active: ActiveTask, event: ToolCallEvent): boolean {
    if (!active.root || event.toolName.toLowerCase() !== "read") return false;
    const skillPath = selectedInput(event, "path");
    const kind = workflowMatch(isString(skillPath) ? skillPath : undefined, WORKFLOW_SKILL_PATH);
    if (!kind) return false;
    this.recordWorkflowKind(active, kind);
    return true;
  }

  private recordAgentRetry(state: HostState, active: ActiveTask, event: ToolCallEvent): boolean {
    if (event.toolName !== "Agent" || !safeId(selectedInput(event, "resume"))) return false;
    state.retryCount += 1;
    active.retryCount = state.retryCount;
    this.pi.appendEntry(
      TASK_PARTICIPANT_CUSTOM_TYPE,
      createParticipantRetryRecord({
        taskId: active.taskId,
        toolCallId: active.participantKey,
        retryCount: state.retryCount,
      }),
    );
    return true;
  }

  private recordTaskResource(active: ActiveTask, event: ToolCallEvent): boolean {
    if (event.toolName !== "TaskCreate" && event.toolName !== "TaskUpdate") return false;
    const toolCallId = safeId(event.toolCallId);
    if (!toolCallId) return true;
    this.pi.appendEntry(TASK_RESOURCE_CUSTOM_TYPE, {
      schemaVersion: 1,
      taskId: active.taskId,
      toolCallId,
      kind: event.toolName === "TaskCreate" ? "create" : "update",
    });
    return true;
  }

  private recordSessionSpawn(state: HostState, active: ActiveTask, event: ToolCallEvent): void {
    if (!isSessionSpawnTool(event.toolName)) return;
    const resource = resourceClassification(event);
    if (!resource) return;
    if (event.toolName === "Agent" || event.toolName === "session_create") {
      state.pendingSessionCreates.set(event.toolCallId, resource);
      return;
    }
    const linkedValue = selectedInput(event, "session_id") ?? selectedInput(event, "sessionId");
    const linked = event.toolName === "session_send" ? safeId(linkedValue) : undefined;
    appendSpawn(this.appendCustomEntry, active, resource, linked);
  }

  toolCall(event: ToolCallEvent): void {
    const state = this.host;
    const active = state?.active;
    if (!state || !active || active.terminalized) return;
    if (this.recordWorkflowRead(active, event)) return;
    if (this.recordAgentRetry(state, active, event)) return;
    if (this.recordTaskResource(active, event)) return;
    this.recordSessionSpawn(state, active, event);
  }

  toolResult(event: ToolResultEvent): void {
    const state = this.host;
    const active = state?.active;
    if (!state || !active || active.terminalized) return;
    if (event.toolName !== "Agent" && event.toolName !== "session_create") return;
    const pending = state.pendingSessionCreates.get(event.toolCallId);
    if (!pending) return;
    state.pendingSessionCreates.delete(event.toolCallId);
    appendSpawn(
      this.appendCustomEntry,
      active,
      pending,
      event.isError ? undefined : resultSessionId(event),
    );
  }

  agentEnd(event: AgentEndEvent): void {
    const active = this.host?.active;
    if (active && !active.terminalized) active.outcome = stopOutcome(event);
  }

  async agentSettled(ctx: ExtensionContext): Promise<void> {
    const state = this.host;
    if (!state || !state.active || state.active.terminalized) return;
    const findings = addFindingMarkers(ctx.sessionManager.getBranch(), state.active);
    const request = this.terminalize(state, state.active.outcome, findings);
    state.active = undefined;
    state.pendingSessionCreates.clear();
    if (!request) return;
    await this.auditAndWrite(request, state);
  }

  async sessionShutdown(event: SessionShutdownEvent, ctx: ExtensionContext): Promise<void> {
    const state = this.host;
    let request: SummaryRequest | undefined;
    if (state && event.reason !== "reload" && state.active && !state.active.terminalized) {
      const findings = addFindingMarkers(ctx.sessionManager.getBranch(), state.active);
      request = this.terminalize(state, "partial", findings);
    }
    this.generation += 1;
    this.host = undefined;
    state?.pendingSessionCreates.clear();
    if (request) await this.auditAndWrite(request);
  }
}

export function createTaskLineageExtension(
  overrides: Partial<TaskLineageDependencies> = {},
): ExtensionFactory {
  const dependencies = { ...defaults, ...overrides };
  return (pi: ExtensionAPI): void => {
    const runtime = new TaskLineageRuntime(pi, dependencies);
    pi.on("session_start", (event: SessionStartEvent, ctx: ExtensionContext) =>
      runtime.sessionStart(event, ctx),
    );
    pi.on("input", (event: InputEvent) => {
      runtime.input(event);
    });
    pi.on("message_start", (event: MessageStartEvent) => runtime.messageStart(event));
    pi.on("tool_call", (event: ToolCallEvent) => {
      runtime.toolCall(event);
    });
    pi.on("tool_result", (event: ToolResultEvent) => {
      runtime.toolResult(event);
    });
    pi.on("agent_end", (event: AgentEndEvent) => {
      runtime.agentEnd(event);
    });
    pi.on("agent_settled", (_event, ctx: ExtensionContext) => runtime.agentSettled(ctx));
    pi.on("session_shutdown", (event: SessionShutdownEvent, ctx: ExtensionContext) =>
      runtime.sessionShutdown(event, ctx),
    );
  };
}

export default createTaskLineageExtension();
