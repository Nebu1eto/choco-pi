import type { DiffSource, DiffStore } from "../../lib/changes/git/model.ts";
import { sourceKey } from "../../lib/changes/git/snapshot.ts";
import {
  createTurnCheckpointProvider,
  turnOnlySource,
  type TurnCheckpointInfo,
} from "../core/checkpoints.ts";
import { type Session, type DiffPaneController, SESSION_SOURCE } from "./pane-state.ts";
import { say } from "./pane-session.ts";
import { refreshChangeTimes, reloadComments, reloadRecorded } from "./recorded-sync.ts";

export function ensureStore(pane: DiffPaneController, session: Session): DiffStore {
  if (session.store) return session.store;
  const ctx = session.ctx;
  const listTurns = pane.deps.listTurns;
  const baseline = pane.deps.sessionBaseline;
  const checkpoints = listTurns
    ? createTurnCheckpointProvider(() => listTurns(ctx), baseline ? () => baseline(ctx) : undefined)
    : undefined;
  const store = pane.deps.createStore(ctx.cwd, checkpoints, session.source);
  session.store = store;
  session.unsubscribeStore = store.subscribe((update) => {
    if (!session.alive) return;
    const generation = session.sourceGeneration;
    followTurn(pane, session);
    const state = generation === session.sourceGeneration ? update : store.getState();
    session.view?.setState(state);
    if (
      state.kind === "ready" &&
      state.snapshot.revision !== session.timesRevision &&
      (session.recorded?.findings.length ?? 0) > 0
    ) {
      void refreshChangeTimes(pane, session);
    }
    if (state.kind === "ready" && state.snapshot.revision !== session.commentsRevision) {
      void reloadComments(pane, session);
    }
    session.host?.requestRender();
  });
  return store;
}

export function applySource(pane: DiffPaneController, session: Session, source: DiffSource): void {
  if (source.kind === "branch-base") session.branchBase = source.base;
  session.source = source;
  delete session.turnOnly;
  session.sourceGeneration += 1;
  const store = ensureStore(pane, session);
  store.setSource(source);
  if (session.view) {
    session.view.source = source;
    session.view.selectedHunk = undefined;
  }
}

export function resetToSessionSource(pane: DiffPaneController, session: Session): void {
  if (session.source.kind === "session") return;
  applySource(pane, session, SESSION_SOURCE);
}

export function turnsOf(pane: DiffPaneController, session: Session): readonly TurnCheckpointInfo[] {
  try {
    return pane.deps.listTurns?.(session.ctx) ?? [];
  } catch {
    return [];
  }
}

export function showTurnOnly(
  pane: DiffPaneController,
  session: Session,
  turns: readonly TurnCheckpointInfo[],
  index: number,
): boolean {
  const turn = turns[index];
  const source = turnOnlySource(turns, index);
  if (!turn || !source) return false;
  applySource(pane, session, source);
  session.turnOnly = turn.turn;
  return true;
}

export function followTurn(pane: DiffPaneController, session: Session): void {
  if (session.turnOnly === undefined) return;
  const turns = turnsOf(pane, session);
  const index = turns.findIndex((turn) => turn.turn === session.turnOnly);
  const source = turnOnlySource(turns, index);
  if (!source) {
    applySource(pane, session, SESSION_SOURCE);
    say(
      pane,
      session,
      "The turn that was shown is not on this branch any more. Diff source: Session changes.",
    );
    return;
  }
  if (sourceKey(source) !== sourceKey(session.source)) showTurnOnly(pane, session, turns, index);
}

export function manualRefresh(pane: DiffPaneController, session: Session): void {
  followTurn(pane, session);
  session.store?.requestRefresh("manual");
  void reloadRecorded(pane, session);
  void reloadComments(pane, session);
}
