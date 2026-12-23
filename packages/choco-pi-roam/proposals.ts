import { randomUUID } from "node:crypto";
import type { SessionId } from "@earendil-works/pi-roam/v1";
import type { CodingSession } from "./coding-session.ts";
import type { DelegationState } from "./tools-contract.ts";

type Proposal = {
  readonly id: string;
  readonly task: string;
  state: "waiting" | "declined" | "sent";
  rowsBefore: number;
};

function progressOf(
  { view: { status }, rows }: CodingSession,
  rowsBefore: number,
): DelegationState {
  if (status.kind === "failed" || status.kind === "refused")
    return { state: "failed", answer: status.why };
  if (status.kind === "running" || status.kind === "starting")
    return { state: "working", answer: "" };
  const answers = rows.slice(rowsBefore).filter(({ kind }) => kind === "answer");
  return { state: "done", answer: answers.at(-1)?.text ?? "" };
}

export class Proposals {
  readonly #bySession = new Map<SessionId, Proposal>();

  waiting(session: SessionId): { readonly id: string; readonly task: string } | null {
    const proposal = this.#bySession.get(session);
    if (proposal?.state !== "waiting") return null;
    return { id: proposal.id, task: proposal.task };
  }

  propose(session: SessionId, task: string): void {
    if (this.waiting(session) !== null)
      throw new Error("an earlier task still waits for the owner");
    this.#bySession.set(session, { id: randomUUID(), task, state: "waiting", rowsBefore: 0 });
  }

  settle(session: SessionId, id: string, sentAfterRows: number | null): string {
    const proposal = this.#bySession.get(session);
    if (proposal?.id !== id || proposal.state !== "waiting")
      throw new Error("this task was already decided");
    proposal.state = sentAfterRows === null ? "declined" : "sent";
    proposal.rowsBefore = sentAfterRows ?? 0;
    return proposal.task;
  }

  state(session: SessionId, coding: CodingSession | undefined): DelegationState {
    const proposal = this.#bySession.get(session);
    if (proposal === undefined) return { state: "none", answer: "" };
    if (proposal.state !== "sent") return { state: proposal.state, answer: "" };
    return coding === undefined
      ? { state: "failed", answer: "choco-pi is gone from this session" }
      : progressOf(coding, proposal.rowsBefore);
  }
}
