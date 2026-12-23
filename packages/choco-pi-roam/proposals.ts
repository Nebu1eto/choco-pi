import { randomUUID } from "node:crypto";
import type { SessionId } from "@earendil-works/pi-roam/v1";
import type { CodingSession } from "./coding-session.ts";
import type { DelegationState } from "./tools-contract.ts";

function heading(id: string): string {
  return `Pi Roam's agent proposed this task (${id.slice(0, 8)}) and the owner allowed it:`;
}

export function handover(id: string, task: string): string {
  return `${heading(id)}\n\n${task}`;
}

type Proposal = {
  readonly id: string;
  readonly task: string;
  state: "waiting" | "declined" | "sending" | "sent" | "failed";
};

function progressOf(coding: CodingSession, id: string): DelegationState {
  const { rows } = coding;
  const { status } = coding.view;
  if (status.kind === "running" || status.kind === "starting")
    return { state: "working", answer: "" };
  const start = rows.findIndex(({ kind, text }) => kind === "user" && text.startsWith(heading(id)));
  const why = status.kind === "failed" || status.kind === "refused" ? status.why : undefined;
  const task = rows[start];
  if (task === undefined)
    return { state: "failed", answer: why ?? "the task is gone from the conversation" };
  if (!coding.answered(task.text)) {
    if (status.kind === "stopping") return { state: "working", answer: "" };
    const answer = ["the run was cut short", why].filter((part) => part !== undefined).join(": ");
    return { state: "failed", answer };
  }
  const after = rows.slice(start + 1);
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
    this.#bySession.set(session, { id: randomUUID(), task, state: "waiting" });
  }

  settle(session: SessionId, id: string, allow: boolean): string {
    const proposal = this.#bySession.get(session);
    if (proposal?.id !== id || proposal.state !== "waiting")
      throw new Error("this task was already decided");
    proposal.state = allow ? "sending" : "declined";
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
      : progressOf(coding, proposal.id);
  }
}
