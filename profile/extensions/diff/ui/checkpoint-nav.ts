import type { DefaultBaseChoice } from "../../lib/changes/git/default-base.ts";
import type { DiffSource } from "../../lib/changes/git/model.ts";
import { chooseTurn, turnSource } from "../core/checkpoints.ts";
import { FALLBACK_BRANCH_BASE } from "./command.ts";
import { sourceLabel } from "./format.ts";
import {
  type Session,
  type DiffPaneController,
  type BranchChoice,
  SESSION_SOURCE,
} from "./pane-state.ts";
import { say, saySource } from "./pane-session.ts";
import { applySource, showTurnOnly, turnsOf } from "./pane-store.ts";

export async function branchSource(
  pane: DiffPaneController,
  session: Session,
  base: string | undefined,
): Promise<BranchChoice> {
  if (base !== undefined) return { kind: "found", source: { kind: "branch-base", base } };
  const known = session.branchBase;
  if (known !== undefined) return { kind: "found", source: { kind: "branch-base", base: known } };
  const resolve = pane.deps.defaultBranchBase;
  if (!resolve) {
    return { kind: "found", source: { kind: "branch-base", base: FALLBACK_BRANCH_BASE } };
  }
  const generation = session.sourceGeneration;
  let choice: DefaultBaseChoice;
  let detail: string | undefined;
  try {
    choice = await resolve(session.ctx.cwd);
  } catch (error) {
    detail = error instanceof Error ? error.message : String(error);
    choice = { kind: "none", message: `Cannot find the default base branch: ${detail}` };
  }
  if (!session.alive || generation !== session.sourceGeneration) return { kind: "stale" };
  if (choice.kind === "none") {
    return detail === undefined
      ? { kind: "none", message: choice.message }
      : { kind: "none", message: choice.message, detail };
  }
  session.branchBase = choice.base;
  return { kind: "found", source: { kind: "branch-base", base: choice.base } };
}

export async function cycleSource(pane: DiffPaneController, session: Session): Promise<void> {
  if (session.turnOnly !== undefined) {
    applySource(pane, session, SESSION_SOURCE);
    saySource(pane, session, SESSION_SOURCE);
    return;
  }
  const now = session.source;
  let next: DiffSource = SESSION_SOURCE;
  let note = "";
  if (now.kind === "session") {
    next = { kind: "uncommitted" };
  } else if (now.kind === "uncommitted") {
    const choice = chooseTurn(turnsOf(pane, session), undefined);
    if (choice.kind === "found") next = turnSource(choice.turn);
    else {
      note = "No turn checkpoint exists in this session yet, so the turn source was skipped. ";
      const branch = await branchSource(pane, session, undefined);
      if (branch.kind === "stale") return;
      if (branch.kind === "found") next = branch.source;
      else note += `${branch.message} `;
    }
  } else if (now.kind === "since-checkpoint") {
    const branch = await branchSource(pane, session, undefined);
    if (branch.kind === "stale") return;
    if (branch.kind === "found") next = branch.source;
    else note = `${branch.message} `;
  }
  applySource(pane, session, next);
  if (note) say(pane, session, `${note}Diff source: ${sourceLabel(next)}.`, "warning");
  else saySource(pane, session, next);
}

export function stepTurn(pane: DiffPaneController, session: Session, delta: -1 | 1): void {
  const turns = turnsOf(pane, session);
  const shown =
    session.turnOnly === undefined ? -1 : turns.findIndex((turn) => turn.turn === session.turnOnly);
  const index = (shown < 0 ? turns.length : shown) + delta;
  if (index >= turns.length) {
    if (session.source.kind === "session") {
      say(pane, session, "Every change of the session is shown; ← shows its newest turn alone.");
      return;
    }
    applySource(pane, session, SESSION_SOURCE);
    saySource(pane, session, SESSION_SOURCE);
    return;
  }
  if (turns.length === 0) {
    say(
      pane,
      session,
      "No turn of this session has a file checkpoint, so no turn can be shown alone.",
    );
    return;
  }
  if (!showTurnOnly(pane, session, turns, index)) {
    say(pane, session, "This is the session's first turn with a file checkpoint.");
    return;
  }
  say(
    pane,
    session,
    `Diff source: ${sourceLabel(session.source)}, ${index + 1} of ${turns.length} (← older, → newer).`,
  );
}
