import type { RecordedAdvisorCalls } from "./excerpt.ts";

type Turn = RecordedAdvisorCalls["turn"];

export interface ConsultLedger {
  readonly starts: { callId: string; turn: Turn }[];
  adopted: { turn: Turn; nested: number } | undefined;
}

export function adoptRecordedConsults(ledger: ConsultLedger, recorded: RecordedAdvisorCalls): void {
  ledger.adopted ??= { turn: recorded.turn, nested: recorded.nested };
}

export function recordConsultStart(ledger: ConsultLedger, callId: string, turn: Turn): void {
  ledger.starts.push({ callId, turn });
}

export function releaseConsults(ledger: ConsultLedger): void {
  ledger.starts.length = 0;
  ledger.adopted = undefined;
}

export function countConsultsThisTurn(
  ledger: ConsultLedger,
  recorded: RecordedAdvisorCalls,
): number {
  const started = ledger.starts.filter(({ turn }) => turn === recorded.turn);
  const startedIds = new Set(started.map(({ callId }) => callId));
  const otherDirect = recorded.direct.filter((callId) => !startedIds.has(callId));
  const { adopted } = ledger;
  const adoptedNested = adopted && adopted.turn === recorded.turn ? adopted.nested : 0;
  return started.length + otherDirect.length + adoptedNested;
}
