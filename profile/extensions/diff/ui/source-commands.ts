import type { DiffSource } from "../../lib/changes/git/model.ts";
import { chooseTurn, turnSource } from "../core/checkpoints.ts";
import { branchSource } from "./checkpoint-nav.ts";
import { userOpen } from "./host-binding.ts";
import type { Session, DiffPaneController } from "./pane-state.ts";
import { say, saySource } from "./pane-session.ts";
import { applySource, resetToSessionSource, turnsOf } from "./pane-store.ts";

export async function showSource(
  pane: DiffPaneController,
  session: Session,
  source: DiffSource,
): Promise<void> {
  applySource(pane, session, source);
  if (session.host) {
    saySource(pane, session, source);
    return;
  }
  if (await userOpen(pane, session, { keepSource: true })) {
    saySource(pane, session, source);
    return;
  }
  if (session.alive) resetToSessionSource(pane, session);
}

export async function sourceBranch(
  pane: DiffPaneController,
  session: Session,
  base: string | undefined,
): Promise<void> {
  const choice = await branchSource(pane, session, base);
  if (choice.kind === "stale") return;
  if (choice.kind === "none") {
    say(pane, session, `${choice.message} The diff source is unchanged.`, "warning");
    return;
  }
  await showSource(pane, session, choice.source);
}

export async function sourceTurn(
  pane: DiffPaneController,
  session: Session,
  turn: number | undefined,
): Promise<void> {
  const choice = chooseTurn(turnsOf(pane, session), turn);
  if (choice.kind === "none") {
    say(pane, session, choice.message, "warning");
    return;
  }
  await showSource(pane, session, turnSource(choice.turn));
}
