import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { CONSULT_ENTRY_TYPE, type ConsultRecord, recordedAdvisorCallsThisTurn } from "./excerpt.ts";

export function recordConsultStart(
  pi: Pick<ExtensionAPI, "appendEntry">,
  callId: string,
  turn: string | undefined,
): void {
  const record: ConsultRecord = turn === undefined ? { callId } : { callId, turn };
  pi.appendEntry(CONSULT_ENTRY_TYPE, record);
}

export function countConsultsInTurn(
  entries: readonly SessionEntry[],
  turn: string | undefined,
): number {
  const recorded = recordedAdvisorCallsThisTurn(entries);
  const started = recorded.started.filter((record) => record.turn === turn).length;
  if (recorded.turn !== turn) return started;
  const startedIds = new Set(recorded.started.map(({ callId }) => callId));
  const unrecordedDirect = recorded.direct.filter((callId) => !startedIds.has(callId));
  return started + unrecordedDirect.length + recorded.nested;
}
