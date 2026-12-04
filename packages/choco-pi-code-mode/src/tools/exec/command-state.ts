import {
  summarizeShellCommand,
  type CommandSummary,
  type ShellAction,
} from "../../shell/summary.ts";

export type ExecCommandStatus = "running" | "done";

export interface ExecCommandRenderInfo {
  hidden: boolean;
  status: ExecCommandStatus;
  actionGroups?: ShellAction[][] | undefined;
}

interface ExecEntry {
  toolCallId: string;
  command: string;
  summary: CommandSummary;
  status: ExecCommandStatus;
  hidden: boolean;
  groupId?: number | undefined;
  invalidate?: () => void | undefined;
}

interface ExecGroup {
  id: number;
  entryIds: string[];
  visibleEntryId: string;
}

export interface ExecCommandTracker {
  getState(command: string): ExecCommandStatus;
  getRenderInfo(toolCallId: string | undefined, command: string): ExecCommandRenderInfo;
  registerRenderContext(toolCallId: string | undefined, invalidate: () => void): void;
  recordStart(toolCallId: string, command: string): void;
  recordPersistentSession(toolCallId: string, sessionId: number): void;
  recordEnd(toolCallId: string): void;
  recordSessionFinished(sessionId: number): void;
  resetExplorationGroup(): void;
  clear(): void;
}

interface TrackerState {
  commandByToolCallId: Map<string, string>;
  runningCountsByCommand: Map<string, number>;
  sessionBackedToolCallIds: Set<string>;
  toolCallIdBySessionId: Map<number, string>;
  entriesByToolCallId: Map<string, ExecEntry>;
  groupsById: Map<number, ExecGroup>;
  activeExplorationGroupId: number | undefined;
  nextGroupId: number;
}

export function createExecCommandTracker(): ExecCommandTracker {
  const state: TrackerState = {
    commandByToolCallId: new Map(),
    runningCountsByCommand: new Map(),
    sessionBackedToolCallIds: new Set(),
    toolCallIdBySessionId: new Map(),
    entriesByToolCallId: new Map(),
    groupsById: new Map(),
    activeExplorationGroupId: undefined,
    nextGroupId: 1,
  };

  return {
    getState: (command) => commandStatus(state, command),
    getRenderInfo: (toolCallId, command) => renderInfoFor(state, toolCallId, command),
    registerRenderContext(toolCallId, invalidate) {
      if (!toolCallId) return;
      const entry = state.entriesByToolCallId.get(toolCallId);
      if (!entry) return;
      entry.invalidate = invalidate;
    },
    recordStart: (toolCallId, command) => {
      recordStart(state, toolCallId, command);
    },
    recordPersistentSession: (toolCallId, sessionId) => {
      recordPersistentSession(state, toolCallId, sessionId);
    },
    recordEnd: (toolCallId) => {
      recordEnd(state, toolCallId);
    },
    recordSessionFinished: (sessionId) => {
      recordSessionFinished(state, sessionId);
    },
    resetExplorationGroup() {
      state.activeExplorationGroupId = undefined;
    },
    clear() {
      state.commandByToolCallId.clear();
      state.runningCountsByCommand.clear();
      state.sessionBackedToolCallIds.clear();
      state.toolCallIdBySessionId.clear();
      state.entriesByToolCallId.clear();
      state.groupsById.clear();
      state.activeExplorationGroupId = undefined;
      state.nextGroupId = 1;
    },
  };
}

function commandStatus(state: TrackerState, command: string): ExecCommandStatus {
  return (state.runningCountsByCommand.get(command) ?? 0) > 0 ? "running" : "done";
}

function incrementCommand(state: TrackerState, command: string): void {
  const counts = state.runningCountsByCommand;
  counts.set(command, (counts.get(command) ?? 0) + 1);
}

function decrementCommand(state: TrackerState, command: string): void {
  const counts = state.runningCountsByCommand;
  const next = (counts.get(command) ?? 0) - 1;
  if (next > 0) {
    counts.set(command, next);
    return;
  }
  counts.delete(command);
}

function invalidateToolCall(state: TrackerState, toolCallId: string | undefined): void {
  if (!toolCallId) return;
  state.entriesByToolCallId.get(toolCallId)?.invalidate?.();
}

function groupForEntry(state: TrackerState, entry: ExecEntry | undefined): ExecGroup | undefined {
  if (!entry?.groupId) return undefined;
  return state.groupsById.get(entry.groupId);
}

function invalidateVisibleEntry(
  state: TrackerState,
  entry: ExecEntry | undefined,
  fallbackToolCallId: string,
): void {
  invalidateToolCall(state, groupForEntry(state, entry)?.visibleEntryId ?? fallbackToolCallId);
}

function renderInfoFor(
  state: TrackerState,
  toolCallId: string | undefined,
  command: string,
): ExecCommandRenderInfo {
  const entry = toolCallId ? state.entriesByToolCallId.get(toolCallId) : undefined;
  if (!entry) return { hidden: false, status: commandStatus(state, command) };
  if (entry.hidden) return { hidden: true, status: entry.status };

  const group = groupForEntry(state, entry);
  if (!group) {
    return {
      hidden: false,
      status: entry.status,
      actionGroups: entry.summary.maskAsExplored ? [entry.summary.actions] : undefined,
    };
  }
  return groupRenderInfo(state, group);
}

function groupRenderInfo(state: TrackerState, group: ExecGroup): ExecCommandRenderInfo {
  const entries = group.entryIds
    .map((groupEntryId) => state.entriesByToolCallId.get(groupEntryId))
    .filter((groupEntry): groupEntry is ExecEntry => Boolean(groupEntry));
  return {
    hidden: false,
    status: entries.some((groupEntry) => groupEntry.status === "running") ? "running" : "done",
    actionGroups: entries.map((groupEntry) => groupEntry.summary.actions),
  };
}

function recordStart(state: TrackerState, toolCallId: string, command: string): void {
  state.commandByToolCallId.set(toolCallId, command);
  incrementCommand(state, command);

  const summary = summarizeShellCommand(command);
  const entry: ExecEntry = {
    toolCallId,
    command,
    summary,
    status: "running",
    hidden: false,
  };
  state.entriesByToolCallId.set(toolCallId, entry);

  if (!summary.maskAsExplored) {
    state.activeExplorationGroupId = undefined;
    return;
  }
  joinExplorationGroup(state, entry);
}

function joinExplorationGroup(state: TrackerState, entry: ExecEntry): void {
  const group = state.activeExplorationGroupId
    ? state.groupsById.get(state.activeExplorationGroupId)
    : undefined;
  if (!group) {
    startExplorationGroup(state, entry);
    return;
  }

  const previousVisibleEntry = state.entriesByToolCallId.get(group.visibleEntryId);
  if (previousVisibleEntry) {
    previousVisibleEntry.hidden = true;
    invalidateToolCall(state, previousVisibleEntry.toolCallId);
  }

  group.entryIds.push(entry.toolCallId);
  group.visibleEntryId = entry.toolCallId;
  entry.groupId = group.id;
}

function startExplorationGroup(state: TrackerState, entry: ExecEntry): void {
  const group: ExecGroup = {
    id: state.nextGroupId++,
    entryIds: [entry.toolCallId],
    visibleEntryId: entry.toolCallId,
  };
  state.groupsById.set(group.id, group);
  state.activeExplorationGroupId = group.id;
  entry.groupId = group.id;
}

function recordPersistentSession(state: TrackerState, toolCallId: string, sessionId: number): void {
  state.sessionBackedToolCallIds.add(toolCallId);
  state.toolCallIdBySessionId.set(sessionId, toolCallId);
  const entry = state.entriesByToolCallId.get(toolCallId);
  if (!entry) return;
  entry.status = "running";
  invalidateVisibleEntry(state, entry, entry.toolCallId);
}

function recordEnd(state: TrackerState, toolCallId: string): void {
  const command = state.commandByToolCallId.get(toolCallId);
  if (!command) return;
  const entry = state.entriesByToolCallId.get(toolCallId);
  if (!state.sessionBackedToolCallIds.has(toolCallId)) {
    decrementCommand(state, command);
    if (entry) entry.status = "done";
  }
  invalidateVisibleEntry(state, entry, toolCallId);
  state.commandByToolCallId.delete(toolCallId);
}

function recordSessionFinished(state: TrackerState, sessionId: number): void {
  const toolCallId = state.toolCallIdBySessionId.get(sessionId);
  if (!toolCallId) return;
  state.toolCallIdBySessionId.delete(sessionId);
  const entry = state.entriesByToolCallId.get(toolCallId);
  if (!entry) return;
  decrementCommand(state, entry.command);
  entry.status = "done";
  state.sessionBackedToolCallIds.delete(toolCallId);
  invalidateVisibleEntry(state, entry, entry.toolCallId);
}
