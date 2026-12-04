import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { compile } from "@earendil-works/pi-schema";

import { rethrowUnlessStaleContext } from "../lifecycle.ts";
import type { RuntimeValue } from "../runtime-values.ts";
import {
  GOAL_ENTRY_TYPE,
  GoalChangedPayloadSchema,
  type GoalEntry,
  GoalEntrySchema,
  type GoalMirror,
  HOST_BRIDGE_SCHEMA_VERSION,
  HOST_BRIDGE_STATUS_KEY,
  type ProgressFrame,
  type ProgressShell,
  type ProgressSubagent,
  SHELL_ENTRY_TYPE,
  ShellEntrySchema,
  type ShellEvent,
  ShellLifecyclePayloadSchema,
  type ShellRecord,
  SUBAGENT_ENTRY_TYPE,
  SUMMARY_MAX_CHARS,
  type SubagentAgent,
  SubagentEntrySchema,
  type SubagentEvent,
  SubagentLifecyclePayloadSchema,
  type SubagentLifecyclePayload,
  type SubagentStatus,
  WORKFLOW_ENTRY_TYPE,
  type WorkflowEntry,
  WorkflowEntrySchema,
  WorkflowPayloadSchema,
} from "./schema.ts";
import type { AgentRecordView, HostBridgeSources, ShellResultView } from "./sources.ts";

export const HOST_BRIDGE_COMMAND = "host-bridge";
export const FRAME_INTERVAL_MS = 250;

export const GOAL_USAGE_INTERVAL_MS = 60_000;
const COMMAND_USAGE =
  "Usage: /host-bridge snapshot | stop subagent <id> | stop shell <id> | goal complete";

type CancelTimer = () => void;

export interface HostBridgeEnvironment {
  host: string | undefined;
  requestedSchema: string | undefined;
}

export function hostFramesEnabled(mode: string, host: string | undefined): boolean {
  return mode === "rpc" && host === "waku";
}

export interface HostBridgeClock {
  now(): number;
  setTimeout(callback: () => void, ms: number): CancelTimer;
}

export interface HostBridgeDependencies {
  sources: HostBridgeSources;
  environment: HostBridgeEnvironment;
  clock: HostBridgeClock;
  warn(message: string): void;
}

type SessionStartReason = "startup" | "reload" | "new" | "resume" | "fork";

export interface HostBridgeContext {
  readonly mode: ExtensionContext["mode"];
  readonly sessionManager: Pick<ExtensionContext["sessionManager"], "getSessionId" | "getBranch">;
  readonly ui: Pick<ExtensionContext["ui"], "setStatus">;
}

export interface HostBridgeApi {
  on(
    event: "session_start",
    handler: (event: { reason: SessionStartReason }, ctx: HostBridgeContext) => void,
  ): void;
  on(event: "session_shutdown", handler: () => void): void;
  readonly events: {
    on(channel: string, handler: (data: RuntimeValue) => void): void;
  };
  appendEntry(customType: string, data: RuntimeValue): void;
  registerCommand(
    name: string,
    options: {
      description: string;
      handler: (args: string, ctx: HostBridgeContext) => Promise<void>;
    },
  ): void;
}

interface ActiveSession {
  readonly generation: number;
  readonly sessionId: string;
  readonly ctx: HostBridgeContext;
  readonly frames: boolean;
  readonly owned: Set<string>;
  readonly agents: Map<string, SubagentAgent>;
  readonly liveShells: Map<string, ShellRecord>;
  lastFrameKey: string | undefined;
  timer: CancelTimer | undefined;
  goalWritten: GoalMirror | null | undefined;
  goalPending: GoalMirror | undefined;
  goalTimer: CancelTimer | undefined;
}

const SUBAGENT_CHANNELS = [
  "created",
  "started",
  "completed",
  "failed",
  "stopped",
  "steered",
] as const satisfies readonly SubagentEvent[];
const SHELL_CHANNELS = [
  "started",
  "exited",
  "stopped",
  "lost",
] as const satisfies readonly ShellEvent[];

const isSubagentEntry = compile(SubagentEntrySchema).check;
const isShellEntry = compile(ShellEntrySchema).check;
const ENTRY_VALIDATORS = {
  [SUBAGENT_ENTRY_TYPE]: isSubagentEntry,
  [SHELL_ENTRY_TYPE]: isShellEntry,
  [GOAL_ENTRY_TYPE]: compile(GoalEntrySchema).check,
  [WORKFLOW_ENTRY_TYPE]: compile(WorkflowEntrySchema).check,
};
type EntryType = keyof typeof ENTRY_VALIDATORS;
const isGoalChangedPayload = compile(GoalChangedPayloadSchema).check;
const isSubagentLifecyclePayload = compile(SubagentLifecyclePayloadSchema).check;
const isShellLifecyclePayload = compile(ShellLifecyclePayloadSchema).check;
const isWorkflowPayload = compile(WorkflowPayloadSchema).check;

function isLive(status: SubagentStatus): boolean {
  return status === "queued" || status === "running";
}

export function mapRecordStatus(status: string, completedAt: number | undefined): SubagentStatus {
  switch (status) {
    case "queued":
      return "queued";
    case "running":
    case "waiting_for_reply":
    case "waiting_for_reset":
    case "interrupted":
      return "running";
    case "completed":
      return "completed";
    case "steered":
      return completedAt === undefined ? "running" : "completed";
    case "error":
      return "failed";
    default:
      return "stopped";
  }
}

function terminalStatusFor(event: SubagentEvent): SubagentStatus | undefined {
  if (event === "completed") return "completed";
  if (event === "failed") return "failed";
  if (event === "stopped") return "stopped";
  return undefined;
}

export function boundSummary(text: string | null | undefined): string | null {
  if (text === null || text === undefined || text.length === 0) return null;
  return Array.from(text).slice(0, SUMMARY_MAX_CHARS).join("");
}

function totalTokens(record: AgentRecordView): number {
  const usage = record.lifetimeUsage;
  return usage.input + usage.output + usage.cacheWrite;
}

function maxTurnsOf(record: AgentRecordView): number | null {
  return record.runOptions?.maxTurns ?? record.invocation?.maxTurns ?? null;
}

function recordModel(sources: HostBridgeSources, active: ActiveSession, record: AgentRecordView) {
  const live = sources.subagents(active.sessionId, () => true).sessionModel(record.id);
  if (live !== undefined) return live;
  return record.spawnModel === undefined
    ? null
    : `${record.spawnModel.provider}/${record.spawnModel.id}`;
}

function recordCwd(record: AgentRecordView): string | null {
  return record.worktree?.workPath ?? record.runOptions?.cwd ?? record.spawnCwd ?? null;
}

function shellFromResult(result: ShellResultView, toolCallId: string | null): ShellRecord {
  return {
    id: result.shellId,
    name: result.name ?? null,
    command: result.command,
    cwd: result.cwd,
    pid: result.pid ?? null,
    exitCode: result.exitCode ?? null,
    startedAt: result.startedAt,
    finishedAt: result.endedAt ?? null,
    toolCallId,
    tailPath: null,
  };
}

function pickShellRecord(payload: ShellRecord): ShellRecord {
  return {
    id: payload.id,
    name: payload.name,
    command: payload.command,
    cwd: payload.cwd,
    pid: payload.pid,
    exitCode: payload.exitCode,
    startedAt: payload.startedAt,
    finishedAt: payload.finishedAt,
    toolCallId: payload.toolCallId,
    tailPath: payload.tailPath,
  };
}

function goalMirror(payload: RuntimeValue): GoalMirror | null | undefined {
  if (!isGoalChangedPayload(payload)) return undefined;
  if (payload === null) return null;
  return {
    goalId: payload.goalId,
    objective: payload.objective,
    status: payload.status,
    revision: payload.revision,
    activeSeconds: payload.usage.activeSeconds,
    pauseReason: payload.pauseReason,
    pausedBy: payload.pausedBy,
  };
}

interface RestoredState {
  agents: Map<string, SubagentAgent>;
  shells: Map<string, ShellRecord>;
}

function restoreFromBranch(entries: readonly SessionEntry[]): RestoredState {
  const agents = new Map<string, SubagentAgent>();
  const shells = new Map<string, ShellRecord>();
  for (const entry of entries) {
    if (entry.type !== "custom") continue;
    if (entry.customType === SUBAGENT_ENTRY_TYPE && isSubagentEntry(entry.data)) {
      agents.set(entry.data.agent.id, entry.data.agent);
    } else if (entry.customType === SHELL_ENTRY_TYPE && isShellEntry(entry.data)) {
      if (entry.data.event === "started") shells.set(entry.data.shell.id, entry.data.shell);
      else shells.delete(entry.data.shell.id);
    }
  }
  for (const [id, agent] of agents) if (!isLive(agent.status)) agents.delete(id);
  return { agents, shells };
}

function parsedSchemaRequest(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim().length === 0) return undefined;
  const parsed = Number(raw);
  return Number.isInteger(parsed) ? parsed : undefined;
}

type InheritedAgentFields = Pick<
  SubagentAgent,
  | "parentId"
  | "role"
  | "model"
  | "description"
  | "background"
  | "cwd"
  | "toolCallId"
  | "outputFile"
  | "startedAt"
>;

const UNKNOWN_AGENT_FIELDS: InheritedAgentFields = {
  parentId: null,
  role: "unknown",
  model: null,
  description: "",
  background: false,
  cwd: null,
  toolCallId: null,
  outputFile: null,
  startedAt: null,
};

const RECORD_UNAVAILABLE_SUMMARY = "lost: the subagent record is no longer available";

const STATUS_EVENTS = {
  queued: "created",
  running: "started",
  completed: "completed",
  failed: "failed",
  stopped: "stopped",
  lost: "stopped",
} as const satisfies Record<SubagentStatus, SubagentEvent>;

type HostCommand =
  | { kind: "snapshot" }
  | { kind: "goal-complete" }
  | { kind: "stop-subagent"; id: string }
  | { kind: "stop-shell"; id: string };

function ownsRecordOf(session: ActiveSession): (record: AgentRecordView) => boolean {
  return (record) =>
    session.owned.has(record.id) ||
    (record.parentAgentId !== undefined && session.owned.has(record.parentAgentId));
}

function firstLineSummary(record: AgentRecordView): string | null {
  return boundSummary(record.result?.split(/\r\n|\n|\r/, 1)[0]);
}

function lostAgent(agent: SubagentAgent, at: number, summary: string): SubagentAgent {
  return { ...agent, status: "lost", finishedAt: at, summary };
}

function reconcileEvent(
  previous: SubagentStatus | undefined,
  status: SubagentStatus,
): SubagentEvent | undefined {
  if (previous === status) return undefined;
  if (previous !== undefined && !isLive(previous) && previous !== "lost") return undefined;
  if (previous === "lost" && isLive(status)) return "resumed";
  return STATUS_EVENTS[status];
}

function terminalEventFor(status: SubagentStatus): "completed" | "failed" | "stopped" {
  if (status === "completed") return "completed";
  if (status === "failed") return "failed";
  return "stopped";
}

function isUsageOnlyChange(
  goal: GoalMirror,
  written: GoalMirror | null | undefined,
): written is GoalMirror {
  if (written === undefined || written === null) return false;
  return (
    goal.goalId === written.goalId &&
    goal.revision === written.revision &&
    goal.objective === written.objective &&
    goal.status === written.status &&
    goal.pauseReason === written.pauseReason &&
    goal.pausedBy === written.pausedBy
  );
}

function cancelGoalTimer(session: ActiveSession): void {
  session.goalTimer?.();
  session.goalTimer = undefined;
}

function parseHostCommand(args: string): HostCommand | undefined {
  const words = args
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 0);
  const [verb, kind, id, ...rest] = words;
  if (verb === "snapshot" && words.length === 1) return { kind: "snapshot" };
  if (verb === "goal" && kind === "complete" && words.length === 2)
    return { kind: "goal-complete" };
  if (verb !== "stop" || id === undefined || rest.length > 0) return undefined;
  if (kind === "subagent") return { kind: "stop-subagent", id };
  if (kind === "shell") return { kind: "stop-shell", id };
  return undefined;
}

function newActiveSession(
  generation: number,
  sessionId: string,
  ctx: HostBridgeContext,
  frames: boolean,
): ActiveSession {
  return {
    generation,
    sessionId,
    ctx,
    frames,
    owned: new Set(),
    agents: new Map(),
    liveShells: new Map(),
    lastFrameKey: undefined,
    timer: undefined,
    goalWritten: undefined,
    goalPending: undefined,
    goalTimer: undefined,
  };
}

function warnAboutNewerSchema(deps: HostBridgeDependencies, loadedInChild: boolean): void {
  const requestedSchema = parsedSchemaRequest(deps.environment.requestedSchema);
  if (loadedInChild || requestedSchema === undefined) return;
  if (requestedSchema <= HOST_BRIDGE_SCHEMA_VERSION) return;
  deps.warn(
    `[host-bridge] CHOCO_PI_HOST_BRIDGE_SCHEMA=${requestedSchema} is newer than supported; sending schema ${HOST_BRIDGE_SCHEMA_VERSION}`,
  );
}

class HostBridgeRuntime {
  private generation = 0;
  private active: ActiveSession | undefined;
  private commandRegistered = false;
  private readonly pi: HostBridgeApi;
  private readonly deps: HostBridgeDependencies;
  private readonly sources: HostBridgeSources;
  private readonly clock: HostBridgeClock;
  private readonly loadedInChild: boolean;

  constructor(pi: HostBridgeApi, deps: HostBridgeDependencies, loadedInChild: boolean) {
    this.pi = pi;
    this.deps = deps;
    this.sources = deps.sources;
    this.clock = deps.clock;
    this.loadedInChild = loadedInChild;
  }

  subscribe(): void {
    const { pi } = this;
    for (const event of SUBAGENT_CHANNELS) {
      pi.events.on(`subagents:${event}`, (payload) => {
        this.onSubagentEvent(event, payload);
      });
    }
    for (const event of SHELL_CHANNELS) {
      pi.events.on(`shells:${event}`, (payload) => {
        this.onShellEvent(event, payload);
      });
    }
    pi.events.on("subagents:workflow_created", (payload) => {
      this.onWorkflow("created", payload);
    });
    pi.events.on("subagents:workflow_completed", (payload) => {
      this.onWorkflow("completed", payload);
    });
    pi.events.on("goal:changed", (payload) => {
      this.onGoalChanged(payload);
    });
    pi.on("session_start", (event, ctx) => {
      this.startSession(event.reason, ctx);
    });
    pi.on("session_shutdown", () => {
      this.shutdown();
    });
  }

  private ownedRecords(session: ActiveSession): AgentRecordView[] {
    const source = this.sources.subagents(session.sessionId, ownsRecordOf(session));
    let records = source.records();
    for (;;) {
      const before = session.owned.size;
      for (const record of records) session.owned.add(record.id);
      if (session.owned.size === before) return records;
      records = source.records();
    }
  }

  private append(session: ActiveSession, customType: EntryType, data: RuntimeValue): boolean {
    if (session !== this.active) return false;
    if (!ENTRY_VALIDATORS[customType](data)) {
      throw new Error(`host-bridge produced an invalid ${customType} entry`);
    }
    try {
      this.pi.appendEntry(customType, data);
      return true;
    } catch (error) {
      rethrowUnlessStaleContext(error);
      this.deactivate(session);
      return false;
    }
  }

  private liveAgentIds(session: ActiveSession): string[] {
    if (this.sources.subagents(session.sessionId, ownsRecordOf(session)).available) {
      return this.ownedRecords(session)
        .filter((record) => isLive(mapRecordStatus(record.status, record.completedAt)))
        .map((record) => record.id);
    }
    const ids: string[] = [];
    for (const [id, agent] of session.agents) if (isLive(agent.status)) ids.push(id);
    return ids;
  }

  private agentFromRecord(
    session: ActiveSession,
    record: AgentRecordView,
    status: SubagentStatus,
    summary: string | null,
  ): SubagentAgent {
    return {
      id: record.id,
      parentId: record.parentAgentId ?? null,
      role: record.type,
      model: recordModel(this.sources, session, record),
      description: record.description,
      background: record.isBackground === true,
      cwd: recordCwd(record),
      toolCallId: record.toolCallId ?? null,
      outputFile: record.outputFile ?? null,
      status,
      startedAt: record.startedAt,
      finishedAt: isLive(status) ? null : (record.completedAt ?? this.clock.now()),
      summary,
    };
  }

  private agentFromPayload(
    session: ActiveSession,
    payload: SubagentLifecyclePayload,
    status: SubagentStatus,
    summary: string | null,
  ): SubagentAgent {
    const inherited: InheritedAgentFields = session.agents.get(payload.id) ?? UNKNOWN_AGENT_FIELDS;
    return {
      id: payload.id,
      parentId: payload.parentAgentId ?? inherited.parentId,
      role: payload.type ?? inherited.role,
      model: payload.model ?? inherited.model,
      description: payload.description ?? inherited.description,
      background: payload.isBackground ?? inherited.background,
      cwd: payload.cwd ?? inherited.cwd,
      toolCallId: payload.toolCallId ?? inherited.toolCallId,
      outputFile: payload.outputFile ?? inherited.outputFile,
      status,
      startedAt: payload.startedAt ?? inherited.startedAt,
      finishedAt: isLive(status) ? null : (payload.completedAt ?? this.clock.now()),
      summary,
    };
  }

  private recordAgent(session: ActiveSession, event: SubagentEvent, agent: SubagentAgent): void {
    session.agents.set(agent.id, agent);
    this.append(session, SUBAGENT_ENTRY_TYPE, {
      schema: HOST_BRIDGE_SCHEMA_VERSION,
      at: this.clock.now(),
      event,
      agent,
      live: this.liveAgentIds(session),
    });
  }

  private onSubagentEvent(event: SubagentEvent, payload: RuntimeValue): void {
    const session = this.active;
    if (session === undefined || !isSubagentLifecyclePayload(payload)) return;
    session.owned.add(payload.id);
    const record = this.sources
      .subagents(session.sessionId, ownsRecordOf(session))
      .record(payload.id);
    const previous = session.agents.get(payload.id)?.status;
    const terminal = terminalStatusFor(event);
    const status =
      terminal ??
      (record === undefined
        ? mapRecordStatus(payload.status ?? "running", payload.completedAt ?? undefined)
        : mapRecordStatus(record.status, record.completedAt));
    const summary = terminal === undefined ? null : boundSummary(payload.summary);
    const resumed =
      (event === "created" || event === "started") && previous !== undefined && !isLive(previous);
    const agent =
      record === undefined
        ? this.agentFromPayload(session, payload, status, summary)
        : this.agentFromRecord(session, record, status, summary);
    this.recordAgent(session, resumed ? "resumed" : event, agent);
    this.schedule(session);
  }

  private onShellEvent(event: ShellEvent, payload: RuntimeValue): void {
    const session = this.active;
    if (session === undefined || !isShellLifecyclePayload(payload)) return;
    const shell = pickShellRecord(payload);
    const known =
      session.liveShells.has(shell.id) ||
      this.sources
        .shells(session.sessionId)
        .shells()
        .some((result) => result.shellId === shell.id);
    if (!known && event !== "started") return;
    if (event === "started") session.liveShells.set(shell.id, shell);
    else session.liveShells.delete(shell.id);
    this.append(session, SHELL_ENTRY_TYPE, {
      schema: HOST_BRIDGE_SCHEMA_VERSION,
      at: this.clock.now(),
      event,
      shell,
      live: [...session.liveShells.keys()],
    });
    this.schedule(session);
  }

  private appendGoal(session: ActiveSession, goal: GoalMirror | null): void {
    cancelGoalTimer(session);
    session.goalPending = undefined;
    const data: GoalEntry = {
      schema: HOST_BRIDGE_SCHEMA_VERSION,
      at: this.clock.now(),
      goal,
    };
    if (this.append(session, GOAL_ENTRY_TYPE, data)) session.goalWritten = goal;
  }

  private flushPendingGoal(session: ActiveSession): void {
    const pending = session.goalPending;
    if (pending !== undefined) this.appendGoal(session, pending);
    else cancelGoalTimer(session);
  }

  private onGoalChanged(payload: RuntimeValue): void {
    const session = this.active;
    if (session === undefined) return;
    const goal = goalMirror(payload);
    if (goal === undefined) return;
    const written = session.goalWritten;
    if (goal === null || !isUsageOnlyChange(goal, written)) {
      this.appendGoal(session, goal);
      return;
    }
    if (goal.activeSeconds === written.activeSeconds) {
      cancelGoalTimer(session);
      session.goalPending = undefined;
      return;
    }
    session.goalPending = goal;
    session.goalTimer ??= this.clock.setTimeout(() => {
      session.goalTimer = undefined;
      if (session === this.active) this.flushPendingGoal(session);
    }, GOAL_USAGE_INTERVAL_MS);
  }

  private onWorkflow(kind: "created" | "completed", payload: RuntimeValue): void {
    const session = this.active;
    if (session === undefined || !isWorkflowPayload(payload)) return;
    const agentIds: string[] = [];
    for (const step of payload.steps) if (step.agentId !== undefined) agentIds.push(step.agentId);
    const data: WorkflowEntry = {
      schema: HOST_BRIDGE_SCHEMA_VERSION,
      at: this.clock.now(),
      event: kind === "completed" && payload.status === "cancelled" ? "cancelled" : kind,
      workflow: { id: payload.workflowId, title: payload.name, agentIds },
    };
    this.append(session, WORKFLOW_ENTRY_TYPE, data);
  }

  private reconcile(session: ActiveSession, records: readonly AgentRecordView[]): void {
    const present = new Set<string>();
    for (const record of records) {
      present.add(record.id);
      const status = mapRecordStatus(record.status, record.completedAt);
      const event = reconcileEvent(session.agents.get(record.id)?.status, status);
      if (event === undefined) continue;
      const summary = isLive(status) ? null : firstLineSummary(record);
      this.recordAgent(session, event, this.agentFromRecord(session, record, status, summary));
      if (session !== this.active) return;
    }
    this.markVanishedAgentsLost(session, present);
  }

  private markVanishedAgentsLost(session: ActiveSession, present: ReadonlySet<string>): void {
    for (const [id, agent] of session.agents) {
      if (!isLive(agent.status) || present.has(id)) continue;
      this.recordAgent(
        session,
        "lost",
        lostAgent(agent, this.clock.now(), RECORD_UNAVAILABLE_SUMMARY),
      );
      if (session !== this.active) return;
    }
  }

  private progressSubagent(record: AgentRecordView): ProgressSubagent {
    return {
      id: record.id,
      status: mapRecordStatus(record.status, record.completedAt),
      toolUses: record.toolUses,
      tokens: totalTokens(record),
      turnCount: null,
      maxTurns: maxTurnsOf(record),
      durationMs: Math.max(0, this.clock.now() - record.startedAt),
      activity: null,
    };
  }

  private runningShellProgress(sessionId: string): ProgressShell[] {
    const shellSource = this.sources.shells(sessionId);
    const shells: ProgressShell[] = [];
    for (const result of shellSource.shells()) {
      if (result.state !== "running") continue;
      shells.push({
        id: result.shellId,
        status: "running",
        bytes: shellSource.bytes(result.shellId),
      });
    }
    return shells;
  }

  private tick(session: ActiveSession): void {
    session.timer = undefined;
    if (session !== this.active) return;
    const records = this.ownedRecords(session);
    this.reconcile(session, records);
    if (session !== this.active) return;
    const shells = this.runningShellProgress(session.sessionId);
    const subagents = records
      .map((record) => this.progressSubagent(record))
      .filter((item) => isLive(item.status));
    const anyLive =
      subagents.length > 0 || shells.length > 0 || this.liveAgentIds(session).length > 0;
    if (session.frames) this.sendFrame(session, subagents, shells);
    if (session !== this.active) return;
    if (anyLive || session.liveShells.size > 0) this.schedule(session);
  }

  private sendFrame(
    session: ActiveSession,
    subagents: ProgressSubagent[],
    shells: ProgressShell[],
  ): void {
    const key = JSON.stringify({
      subagents: subagents.map((item) => ({ ...item, durationMs: 0 })),
      shells,
    });
    if (key === session.lastFrameKey) return;
    if (session.lastFrameKey === undefined && subagents.length === 0 && shells.length === 0) return;
    session.lastFrameKey = key;
    const frame: ProgressFrame = {
      schema: HOST_BRIDGE_SCHEMA_VERSION,
      at: this.clock.now(),
      subagents,
      shells,
    };
    try {
      session.ctx.ui.setStatus(HOST_BRIDGE_STATUS_KEY, JSON.stringify(frame));
    } catch (error) {
      rethrowUnlessStaleContext(error);
      this.deactivate(session);
    }
  }

  private schedule(session: ActiveSession): void {
    if (session !== this.active || session.timer !== undefined) return;
    session.timer = this.clock.setTimeout(() => {
      this.tick(session);
    }, FRAME_INTERVAL_MS);
  }

  private deactivate(session: ActiveSession): void {
    session.timer?.();
    session.timer = undefined;
    cancelGoalTimer(session);
    session.goalPending = undefined;
    if (this.active === session) this.active = undefined;
  }

  private restoreAgents(
    session: ActiveSession,
    restored: ReadonlyMap<string, SubagentAgent>,
    reason: SessionStartReason,
  ): boolean {
    const mayAdopt = reason !== "fork";
    const candidates = this.sources.subagents(session.sessionId, (record) =>
      restored.has(record.id),
    );
    const lost: SubagentAgent[] = [];
    for (const [id, agent] of restored) {
      if (mayAdopt && candidates.record(id) !== undefined) {
        session.owned.add(id);
        session.agents.set(id, agent);
      } else {
        lost.push(agent);
      }
    }
    for (const agent of lost) {
      this.recordAgent(
        session,
        "lost",
        lostAgent(agent, this.clock.now(), `lost: no live runtime after ${reason}`),
      );
      if (session !== this.active) return false;
    }
    return true;
  }

  private restoreShells(
    session: ActiveSession,
    restored: ReadonlyMap<string, ShellRecord>,
    mayAdopt: boolean,
  ): boolean {
    const liveShells = new Map(
      this.sources
        .shells(session.sessionId)
        .shells()
        .filter((result) => result.state === "running")
        .map((result) => [result.shellId, result]),
    );
    for (const [id, shell] of restored) {
      if (mayAdopt && liveShells.has(id)) {
        session.liveShells.set(id, shell);
        continue;
      }
      this.append(session, SHELL_ENTRY_TYPE, {
        schema: HOST_BRIDGE_SCHEMA_VERSION,
        at: this.clock.now(),
        event: "lost",
        shell,
        live: [...session.liveShells.keys()].filter((liveId) => liveId !== id),
      });
      if (session !== this.active) return false;
    }
    return true;
  }

  private restore(session: ActiveSession, reason: SessionStartReason): void {
    const restored = restoreFromBranch(session.ctx.sessionManager.getBranch());
    if (!this.restoreAgents(session, restored.agents, reason)) return;
    if (!this.restoreShells(session, restored.shells, reason !== "fork")) return;
    if (session.agents.size > 0 || session.liveShells.size > 0) this.schedule(session);
  }

  private settleFinishedAgents(
    session: ActiveSession,
    records: readonly AgentRecordView[],
    current: ReadonlyMap<string, SubagentStatus>,
  ): boolean {
    const byId = new Map(records.map((record) => [record.id, record]));
    for (const [id, agent] of session.agents) {
      if (!isLive(agent.status)) continue;
      const status = current.get(id);
      if (status !== undefined && isLive(status)) continue;
      const record = byId.get(id);
      if (record === undefined || status === undefined) {
        this.recordAgent(
          session,
          "lost",
          lostAgent(agent, this.clock.now(), RECORD_UNAVAILABLE_SUMMARY),
        );
      } else {
        const summary = firstLineSummary(record);
        const finished = this.agentFromRecord(session, record, status, summary);
        this.recordAgent(session, terminalEventFor(status), finished);
      }
      if (session !== this.active) return false;
    }
    return true;
  }

  private announceLiveAgents(
    session: ActiveSession,
    records: readonly AgentRecordView[],
    current: ReadonlyMap<string, SubagentStatus>,
  ): boolean {
    for (const record of records) {
      const status = current.get(record.id);
      if (status === undefined || !isLive(status)) continue;
      session.agents.set(record.id, this.agentFromRecord(session, record, status, null));
    }
    for (const record of records) {
      const agent = session.agents.get(record.id);
      if (agent === undefined || !isLive(agent.status)) continue;
      this.recordAgent(session, "started", agent);
      if (session !== this.active) return false;
    }
    return true;
  }

  private announceLiveShells(session: ActiveSession): boolean {
    const shellSource = this.sources.shells(session.sessionId);
    if (shellSource.available) session.liveShells.clear();
    for (const result of shellSource.shells()) {
      if (result.state !== "running") continue;
      const shell = shellFromResult(result, shellSource.toolCallIdOf(result.shellId));
      session.liveShells.set(shell.id, shell);
    }
    for (const shell of session.liveShells.values()) {
      this.append(session, SHELL_ENTRY_TYPE, {
        schema: HOST_BRIDGE_SCHEMA_VERSION,
        at: this.clock.now(),
        event: "started",
        shell,
        live: [...session.liveShells.keys()],
      });
      if (session !== this.active) return false;
    }
    return true;
  }

  private snapshot(session: ActiveSession): void {
    this.appendGoal(session, goalMirror(this.sources.goals(session.sessionId).goal()) ?? null);
    const records = this.ownedRecords(session);
    const current = new Map<string, SubagentStatus>();
    for (const record of records) {
      current.set(record.id, mapRecordStatus(record.status, record.completedAt));
    }
    const recordsAvailable = this.sources.subagents(
      session.sessionId,
      ownsRecordOf(session),
    ).available;
    if (recordsAvailable && !this.settleFinishedAgents(session, records, current)) return;
    if (!this.announceLiveAgents(session, records, current)) return;
    if (!this.announceLiveShells(session)) return;
    this.schedule(session);
  }

  private stopSubagent(session: ActiveSession, sessionId: string, id: string): void {
    const owned = this.ownedRecords(session).some((record) => record.id === id);
    if (!owned || !this.sources.subagents(sessionId, ownsRecordOf(session)).stop(id)) {
      throw new Error(`Subagent not found or not running: ${id}`);
    }
  }

  private async stopShell(session: ActiveSession, sessionId: string, id: string): Promise<void> {
    const owned = this.sources
      .shells(sessionId)
      .shells()
      .some((result) => result.shellId === id);
    if (!owned) throw new Error(`Shell not found: ${id}`);
    const commandGeneration = session.generation;
    await this.sources.shells(sessionId).stop(id);
    if (commandGeneration !== this.generation || session !== this.active) return;
    this.schedule(session);
  }

  private async runCommand(args: string, ctx: HostBridgeContext): Promise<void> {
    const session = this.active;
    if (ctx.mode !== "rpc") throw new Error("host-bridge commands are available only in rpc mode");
    const sessionId = ctx.sessionManager.getSessionId();
    if (session === undefined || session.sessionId !== sessionId) {
      throw new Error("host-bridge is not active for this session");
    }
    const command = parseHostCommand(args);
    if (command === undefined) throw new Error(COMMAND_USAGE);
    if (command.kind === "snapshot") {
      this.snapshot(session);
      return;
    }
    if (command.kind === "goal-complete") {
      this.sources.goals(sessionId).complete(ctx);
      return;
    }
    if (command.kind === "stop-subagent") {
      this.stopSubagent(session, sessionId, command.id);
      return;
    }
    await this.stopShell(session, sessionId, command.id);
  }

  private registerCommandOnce(): void {
    if (this.commandRegistered) return;
    this.commandRegistered = true;
    this.pi.registerCommand(HOST_BRIDGE_COMMAND, {
      description: "Host bridge control (rpc only): snapshot, stop, goal complete",
      handler: (args, commandCtx) => this.runCommand(args, commandCtx),
    });
  }

  private startSession(reason: SessionStartReason, ctx: HostBridgeContext): void {
    this.generation += 1;
    if (this.active !== undefined) this.deactivate(this.active);
    const sessionId = ctx.sessionManager.getSessionId();
    if (this.loadedInChild || this.sources.isChildSession(sessionId)) return;
    const rpc = ctx.mode === "rpc";
    const frames = hostFramesEnabled(ctx.mode, this.deps.environment.host);
    const session = newActiveSession(this.generation, sessionId, ctx, frames);
    this.active = session;
    if (rpc) this.registerCommandOnce();
    this.restore(session, reason);
  }

  private shutdown(): void {
    this.generation += 1;
    const session = this.active;
    if (session === undefined) return;
    this.flushPendingGoal(session);
    if (this.active !== undefined) this.deactivate(this.active);
  }
}

export function registerHostBridge(pi: HostBridgeApi, deps: HostBridgeDependencies): void {
  const loadedInChild = deps.sources.inChildLoad();
  warnAboutNewerSchema(deps, loadedInChild);
  new HostBridgeRuntime(pi, deps, loadedInChild).subscribe();
}
