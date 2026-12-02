import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { DiffSource, DiffStore } from "../../lib/changes/git/model.ts";
import { sanitizeTerminalText } from "../../lib/changes/terminal-text.ts";
import { createTurnCheckpointProvider } from "../core/checkpoints.ts";
import { isStaleContextError } from "../../lib/lifecycle.ts";
import {
  DEFAULT_DIFF_PANE_DEFAULT,
  DEFAULT_DIFF_PANE_WRAP,
  type DiffPaneDefault,
  type DiffPaneWrap,
} from "../../lib/agent-preferences.ts";
import type { RuntimeValue } from "../../lib/runtime-values.ts";
import { sourceLabel, type PaneColor } from "./format.ts";
import { createPrefsStore, DEFAULT_PANE_PREFS, prefsPath, type PrefsStore } from "./prefs.ts";
import { appendToEditor } from "../../lib/changes/references.ts";
import { type Session, type DiffPaneController, SESSION_SOURCE } from "./pane-state.ts";
import { refreshChangeTimes, reloadComments } from "./recorded-sync.ts";
import { followTurn } from "./checkpoint-nav.ts";

export function prefs(pane: DiffPaneController): PrefsStore {
  pane.prefsStore ??= createPrefsStore(
    prefsPath(pane.deps.agentDir()),
    pane.deps.prefsIo,
    pane.deps.clock,
  );
  return pane.prefsStore;
}

export function sessionFor(pane: DiffPaneController, ctx: ExtensionContext): Session {
  if (pane.current?.alive) return pane.current;
  const session: Session = {
    ctx,
    alive: true,
    userActed: false,
    width: DEFAULT_PANE_PREFS.width,
    recordedGeneration: 0,
    commentsGeneration: 0,
    source: SESSION_SOURCE,
    sourceGeneration: 0,
    defaultStatus: DEFAULT_DIFF_PANE_DEFAULT,
    defaultStatusChosen: false,
    wrapMode: DEFAULT_DIFF_PANE_WRAP,
    wrapModeChosen: false,
    autoArmed: true,
    autoHinted: false,
    autoFailed: false,
    autoCheck: "idle",
  };
  if (pane.deps.onDefaultStatusChange) {
    session.unsubscribeDefaultStatus = pane.deps.onDefaultStatusChange((status) => {
      if (!session.alive || pane.current !== session) return;
      session.defaultStatus = status;
      session.defaultStatusChosen = true;
      if (status === "auto") session.autoArmed = true;
    });
  }
  if (pane.deps.onWrapModeChange) {
    session.unsubscribeWrapMode = pane.deps.onWrapModeChange((mode) => {
      if (!session.alive || pane.current !== session) return;
      const changed = session.wrapMode !== mode;
      session.wrapMode = mode;
      session.wrapModeChosen = true;
      if (changed && session.view) {
        session.view.invalidate();
        session.view.revealSelection();
        session.host?.requestRender();
      }
    });
  }
  pane.current = session;
  return pane.current;
}

export function persist(pane: DiffPaneController, session: Session): void {
  prefs(pane).save({
    width: session.width,
  });
}

export async function readDefaultStatusSafe(pane: DiffPaneController): Promise<DiffPaneDefault> {
  const read = pane.deps.readDefaultStatus;
  if (!read) return DEFAULT_DIFF_PANE_DEFAULT;
  try {
    return await read();
  } catch {
    return DEFAULT_DIFF_PANE_DEFAULT;
  }
}

export async function readWrapModeSafe(pane: DiffPaneController): Promise<DiffPaneWrap> {
  const read = pane.deps.readWrapMode;
  if (!read) return DEFAULT_DIFF_PANE_WRAP;
  try {
    return await read();
  } catch {
    return DEFAULT_DIFF_PANE_WRAP;
  }
}

export function sessionHasBaseline(pane: DiffPaneController, session: Session): boolean {
  try {
    if (pane.deps.sessionBaseline) {
      return pane.deps.sessionBaseline(session.ctx).kind === "checkpoint";
    }
    return (pane.deps.listTurns?.(session.ctx).length ?? 0) > 0;
  } catch {
    return false;
  }
}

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

export function say(
  pane: DiffPaneController,
  session: Session,
  text: string,
  color: PaneColor = "muted",
): void {
  if (session.view && session.host) {
    session.view.setMessage(text, color);
    session.host.requestRender();
  } else {
    session.ctx.ui.notify(
      sanitizeTerminalText(text),
      color === "warning" || color === "error" ? "warning" : "info",
    );
  }
}

export function saySource(pane: DiffPaneController, session: Session, source: DiffSource): void {
  if (session.view && session.host) {
    session.view.clearMessage();
    session.host.requestRender();
  } else {
    say(pane, session, `Diff source: ${sourceLabel(source)}.`);
  }
}

export function reportFailure(
  pane: DiffPaneController,
  session: Session,
  text: string,
  error: RuntimeValue,
): void {
  if (!session.alive || isStaleContextError(error)) return;
  try {
    say(pane, session, text, "error");
  } catch (failure) {
    if (isStaleContextError(failure) || !session.view || !session.host) return;
    try {
      session.ctx.ui.notify(sanitizeTerminalText(text), "warning");
    } catch {}
  }
}

export function returnToEditor(pane: DiffPaneController, session: Session): void {
  if (session.host?.isFocused()) session.host.unfocus();
}

export function insertIntoEditor(pane: DiffPaneController, session: Session, text: string): void {
  const ui = session.ctx.ui;
  ui.setEditorText(appendToEditor(ui.getEditorText(), text));
  returnToEditor(pane, session);
}

export function shutdown(pane: DiffPaneController, session: Session): void {
  session.alive = false;
  if (pane.current === session) pane.current = undefined;
  session.unsubscribeDefaultStatus?.();
  session.unsubscribeDefaultStatus = undefined;
  session.unsubscribeWrapMode?.();
  session.unsubscribeWrapMode = undefined;
  session.escapeArmedUntil = undefined;
  session.removeInputListener?.();
  session.removeInputListener = undefined;
  session.host?.uninstall();
  session.host = undefined;
  session.unsubscribeStore?.();
  session.unsubscribeStore = undefined;
  session.store?.dispose();
  session.store = undefined;
  session.view?.dispose();
  session.view = undefined;
  session.tui = undefined;
  session.recordedGeneration += 1;
}
