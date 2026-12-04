import { createAccountingState, type AccountingState } from "./goal-accounting.ts";
import { createGoalUserInputRecord, type GoalUserInputRecord } from "./goal-user-input-record.ts";
import { createGoalRecoveryMachine, type GoalRecoveryMachineState } from "./recovery-machine.ts";
import {
  createStaleQueuedWorkGuard,
  type StaleQueuedWorkGuard,
} from "./stale-queued-work-guard.ts";

export interface GoalRuntimeState {
  accounting: AccountingState;
  recoveryState: GoalRecoveryMachineState;
  agentRunSequence: number;
  agentRunning: boolean;
  currentTurnIndex: number | null;
  agentRunFromContinuation: boolean;
  agentRunToolNames: string[];
  noActionContinuationRuns: number;
  staleQueuedWorkGuard: StaleQueuedWorkGuard;
  userInputs: GoalUserInputRecord;
}

export function createGoalRuntimeState(): GoalRuntimeState {
  return {
    accounting: createAccountingState(),
    recoveryState: createGoalRecoveryMachine(),
    agentRunSequence: 0,
    agentRunning: false,
    currentTurnIndex: null,
    agentRunFromContinuation: false,
    agentRunToolNames: [],
    noActionContinuationRuns: 0,
    staleQueuedWorkGuard: createStaleQueuedWorkGuard(),
    userInputs: createGoalUserInputRecord(),
  };
}
