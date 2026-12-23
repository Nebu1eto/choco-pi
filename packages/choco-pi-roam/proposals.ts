import { randomUUID } from "node:crypto";
import type { SessionId } from "@earendil-works/pi-roam/v1";
import type { CodingSession } from "./coding-session.ts";
import type { DelegationState } from "./tools-contract.ts";

export const HANDED_OVER = "Pi Roam's agent proposed this task and the owner allowed it:\n\n";

type Proposal = {
  readonly id: string;
  readonly task: string;
  state: "waiting" | "declined" | "sending" | "sent" | "failed";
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
  const later = rows.slice(rowsBefore);
  const start = later.findIndex(
    ({ kind, text }) => kind === "user" && text.startsWith(HANDED_OVER),
  );
  if (start === -1) return { state: "failed", answer: "the task is gone from the conversation" };
  const after = later.slice(start + 1);
  const end = after.findIndex(({ kind }) => kind === "user");
  const own = end === -1 ? after : after.slice(0, end);
  return { state: "done", answer: own.findLast(({ kind }) => kind === "answer")?.text ?? "" };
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
    proposal.state = sentAfterRows === null ? "declined" : "sending";
    proposal.rowsBefore = sentAfterRows ?? 0;
    return proposal.task;
  }

  delivered(session: SessionId, id: string, arrived: boolean): void {
    const proposal = this.#bySession.get(session);
    if (proposal?.id === id) proposal.state = arrived ? "sent" : "failed";
  }

  state(session: SessionId, coding: CodingSession | undefined): DelegationState {
    const proposal = this.#bySession.get(session);
    if (proposal === undefined) return { state: "none", answer: "" };
    if (proposal.state === "sending") return { state: "working", answer: "" };
    if (proposal.state === "failed")
      return { state: "failed", answer: "choco-pi did not take the task" };
    if (proposal.state !== "sent") return { state: proposal.state, answer: "" };
    return coding === undefined
      ? { state: "failed", answer: "choco-pi is gone from this session" }
      : progressOf(coding, proposal.rowsBefore);
  }
}
