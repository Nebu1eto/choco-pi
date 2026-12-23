import {
  compile,
  int,
  lit,
  obj,
  oneOf,
  opt,
  str,
  union,
  bool,
  type Static,
} from "@earendil-works/pi-schema";
import { capJournalText } from "./revival-journal.ts";
import {
  WorkflowDefinitionSchema,
  type WorkflowDefinition,
  type WorkflowEvent,
  type WorkflowResult,
  type WorkflowStatus,
  type WorkflowStepResult,
} from "./workflow.ts";

export const WORKFLOW_JOURNAL_ENTRY = "subagents:workflow-journal";

const timestamp = () => int({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });

const StepResultSchema = obj(
  {
    id: str({ minLength: 1 }),
    agentId: opt(str()),
    status: oneOf(["pending", "running", "completed", "error", "skipped", "cancelled"]),
    output: opt(str()),
    error: opt(str()),
    startedAt: opt(timestamp()),
    completedAt: opt(timestamp()),
  },
  { open: true },
);

const SettledStatusSchema = oneOf(["completed", "completed_with_errors", "error", "cancelled"]);

const EventSchema = union([
  obj({ kind: lit("start"), startedAt: timestamp(), definition: WorkflowDefinitionSchema }),
  obj({ kind: lit("definition"), definition: WorkflowDefinitionSchema, sealed: bool() }),
  obj({ kind: lit("step"), step: StepResultSchema }),
  obj({ kind: lit("cancel") }),
  obj({ kind: lit("abandon") }),
  obj({ kind: lit("settle"), status: SettledStatusSchema, completedAt: timestamp() }),
  obj({ kind: lit("stop"), epoch: timestamp() }),
  obj({ kind: lit("resume"), cause: oneOf(["restart", "stop"]) }),
  obj({ kind: lit("notified") }),
]);

const WorkflowJournalDataSchema = obj(
  {
    v: lit(1),
    rootSessionId: str({ minLength: 1 }),
    workflowId: str({ minLength: 1 }),
    at: timestamp(),
    event: EventSchema,
  },
  { open: true },
);

export type WorkflowJournalData = Static<typeof WorkflowJournalDataSchema>;
export type WorkflowJournalEvent = WorkflowJournalData["event"];
type SettledStatus = Static<typeof SettledStatusSchema>;

const isWorkflowJournalData = compile(WorkflowJournalDataSchema).check;

export interface WorkflowJournalState {
  workflowId: string;
  startedAt: number;
  definition: WorkflowDefinition;
  sealed: boolean;
  steps: Map<string, WorkflowStepResult>;
  stoppedEpoch?: number;
  cancelled: boolean;
  settled?: { status: SettledStatus; completedAt: number };
  notified: boolean;
}

function capStep(step: WorkflowStepResult): WorkflowStepResult {
  const copy: WorkflowStepResult = { id: step.id, status: step.status };
  if (step.agentId !== undefined) copy.agentId = step.agentId;
  if (step.output !== undefined) copy.output = capJournalText(step.output, undefined);
  if (step.error !== undefined) copy.error = capJournalText(step.error, undefined);
  if (step.startedAt !== undefined) copy.startedAt = step.startedAt;
  if (step.completedAt !== undefined) copy.completedAt = step.completedAt;
  return copy;
}

function isSettledStatus(status: WorkflowStatus): status is SettledStatus {
  return (
    status === "completed" ||
    status === "completed_with_errors" ||
    status === "error" ||
    status === "cancelled"
  );
}

export function journalEventOf(event: WorkflowEvent): WorkflowJournalEvent | undefined {
  switch (event.kind) {
    case "start":
      return { kind: "start", startedAt: event.startedAt, definition: event.definition };
    case "definition":
      return { kind: "definition", definition: event.definition, sealed: event.sealed };
    case "step":
      return { kind: "step", step: capStep(event.step) };
    case "cancel":
      return { kind: "cancel" };
    case "settle":
      return isSettledStatus(event.result.status)
        ? {
            kind: "settle",
            status: event.result.status,
            completedAt: event.result.completedAt ?? Date.now(),
          }
        : undefined;
  }
  return undefined;
}

export function buildWorkflowJournalData(
  rootSessionId: string,
  workflowId: string,
  event: WorkflowJournalEvent,
): WorkflowJournalData {
  const clonedEvent: unknown = JSON.parse(JSON.stringify(event));
  const data = {
    v: 1,
    rootSessionId,
    workflowId,
    at: Date.now(),
    event: clonedEvent,
  };
  if (!isWorkflowJournalData(data)) {
    throw new Error(`Invalid workflow journal entry for ${workflowId}.`);
  }
  return data;
}

export interface WorkflowJournalEntryView {
  type: string;
  customType?: string;
  data?: unknown;
}

type StartEvent = Extract<WorkflowJournalEvent, { kind: "start" }>;

type ProgressEvent = Exclude<WorkflowJournalEvent, StartEvent>;

function startedWorkflowState(workflowId: string, event: StartEvent): WorkflowJournalState {
  const steps = new Map<string, WorkflowStepResult>();
  for (const step of event.definition.steps) {
    steps.set(step.id, { id: step.id, status: "pending" });
  }
  return {
    workflowId,
    startedAt: event.startedAt,
    definition: event.definition,
    sealed: event.definition.dynamic !== true,
    steps,
    cancelled: false,
    notified: false,
  };
}

function applyWorkflowEvent(state: WorkflowJournalState, event: ProgressEvent): void {
  switch (event.kind) {
    case "definition":
      state.definition = event.definition;
      state.sealed = event.sealed;
      for (const step of event.definition.steps) {
        if (!state.steps.has(step.id)) state.steps.set(step.id, { id: step.id, status: "pending" });
      }
      break;
    case "step":
      state.steps.set(event.step.id, { ...event.step });
      break;
    case "cancel":
      state.cancelled = true;
      break;
    case "abandon":
      state.cancelled = true;
      state.stoppedEpoch = undefined;
      break;
    case "settle":
      state.settled = { status: event.status, completedAt: event.completedAt };
      break;
    case "stop":
      if (state.settled === undefined || state.stoppedEpoch !== undefined) {
        state.stoppedEpoch = event.epoch;
      }
      break;
    case "resume":
      state.settled = undefined;
      state.stoppedEpoch = undefined;
      state.cancelled = false;
      state.notified = false;
      break;
    case "notified":
      state.notified = true;
      break;
  }
}

function journalDataOf(
  entry: WorkflowJournalEntryView,
  rootSessionId: string,
): WorkflowJournalData | undefined {
  if (entry.type !== "custom" || entry.customType !== WORKFLOW_JOURNAL_ENTRY) return undefined;
  const data = entry.data;
  if (!isWorkflowJournalData(data) || data.rootSessionId !== rootSessionId) return undefined;
  return data;
}

export function reduceWorkflowJournal(
  entries: readonly WorkflowJournalEntryView[],
  rootSessionId: string,
): Map<string, WorkflowJournalState> {
  const states = new Map<string, WorkflowJournalState>();
  for (const entry of entries) {
    const data = journalDataOf(entry, rootSessionId);
    if (data === undefined) continue;
    const event = data.event;
    if (event.kind === "start") {
      states.set(data.workflowId, startedWorkflowState(data.workflowId, event));
      continue;
    }
    const state = states.get(data.workflowId);
    if (state !== undefined) applyWorkflowEvent(state, event);
  }
  return states;
}

export function workflowResultOf(state: WorkflowJournalState): WorkflowResult {
  const status: WorkflowStatus =
    state.settled?.status ?? (state.cancelled ? "cancelled" : "interrupted");
  return {
    workflowId: state.workflowId,
    name: state.definition.name,
    dynamic: state.definition.dynamic === true,
    sealed: state.sealed,
    status,
    startedAt: state.startedAt,
    completedAt: state.settled?.completedAt,
    steps: state.definition.steps.map((step) => ({
      ...(state.steps.get(step.id) ?? { id: step.id, status: "pending" }),
    })),
  };
}
