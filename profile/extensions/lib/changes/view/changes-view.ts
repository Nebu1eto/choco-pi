import { Input, matchesKey } from "@earendil-works/pi-tui";
import { actionFor, type ChangesAction } from "./keys.ts";
import { KEYBOARD_RESIZE_STEP, type PaneSurface, type PointerGesture } from "./surface.ts";
import { hunkRangeText } from "../references.ts";
import { isSensitiveFile } from "../sensitive.ts";
import { cursorRows, selectedLineIndexes, type CursorRow } from "./line-cursor.ts";
import type { AskTarget, PinnedRow } from "./changes-view-state.ts";
import { ChangesViewNavigation } from "./navigation.ts";
export type { CommentPlacement, PaneComment } from "./items.ts";
export {
  findingKey,
  HIDDEN_CONTENTS,
  normalizeFindingPath,
  renderUnifiedBody,
  terminalSafeFile,
  type AskTarget,
  type BodyLayout,
  type ChangesViewOptions,
  type FileBodyRenderer,
  type PaneActions,
  type RowDetail,
  type ViewStore,
} from "./changes-view-state.ts";

type KeyAction = Exclude<ChangesAction, "back">;

type KeyHandler = (view: ChangesView, line: boolean) => void;

export class ChangesView extends ChangesViewNavigation implements PaneSurface {
  rowTarget(row: number): CursorRow | undefined {
    for (const entry of this.blockRows) {
      const offset = row - entry.start;
      if (offset >= 0 && offset < entry.block.lines.length) return entry.block.stops?.[offset];
    }
    return undefined;
  }

  protected lineRows(path: string, hunkId: string): Array<{ row: number; lineIndex: number }> {
    const rows: Array<{ row: number; lineIndex: number }> = [];
    for (const entry of this.blockRows) {
      if (entry.block.stops?.[0]?.path !== path) continue;
      entry.block.stops.forEach((stop, offset) => {
        if (stop?.hunkId === hunkId && stop.lineIndex !== undefined) {
          rows.push({ row: entry.start + offset, lineIndex: stop.lineIndex });
        }
      });
    }
    return rows;
  }

  protected dragTo(row: number): boolean {
    const selection = this.selectedHunk;
    const from = this.cursorLine;
    if (!selection || from === undefined) return false;
    let nearest: { row: number; lineIndex: number } | undefined;
    for (const entry of this.lineRows(selection.path, selection.hunkId)) {
      if (!nearest || Math.abs(entry.row - row) < Math.abs(nearest.row - row)) nearest = entry;
    }
    if (!nearest || nearest.lineIndex === from) return false;
    this.extendLineSelection(nearest.lineIndex - from);
    return this.cursorLine !== from;
  }

  pointer(gesture: PointerGesture): boolean {
    if (this.noteInput || this.disposed) return false;
    const pinned = this.pinned.find((pin) => pin.row === gesture.row);
    if (pinned && gesture.kind !== "drag") return this.pointPinned(pinned, gesture);
    const line = this.cursorMode === "line";
    if (gesture.kind === "drag") return this.pointDrag(gesture.row, line);
    const target = this.rowTarget(gesture.row);
    if (!target) return false;
    if (target.itemId !== undefined) return this.pointItem(target.path, target.itemId, gesture);
    const onLine = line && target.hunkId !== undefined && target.lineIndex !== undefined;
    if (gesture.kind === "press") return this.pressLine(target, gesture, onLine);
    return this.clickTarget(target, line, onLine);
  }

  private clearTransientMessage(): void {
    if (!this.options.keepMessages) this.message = undefined;
  }

  private pointPinned(pinned: PinnedRow, gesture: PointerGesture): boolean {
    if (gesture.kind !== "click") return false;
    const index = this.files().findIndex((file) => file.path === pinned.path);
    if (index < 0) return false;
    this.clearTransientMessage();
    if (pinned.hunkId === undefined) this.select(index);
    else {
      const header = { path: pinned.path, hunkId: pinned.hunkId };
      this.setCursor(this.options.hunkStops ? header : { ...header, lineIndex: 0 });
    }
    this.actions.requestRender();
    return true;
  }

  private pointDrag(row: number, line: boolean): boolean {
    if (!line) return false;
    if (this.dragTo(row)) this.actions.requestRender();
    return true;
  }

  private pointItem(path: string, itemId: string, gesture: PointerGesture): boolean {
    if (gesture.kind !== "click") return false;
    this.clearTransientMessage();
    this.setCursor({ path, itemId });
    this.toggleItem(itemId);
    this.actions.requestRender();
    return true;
  }

  private pressLine(target: CursorRow, gesture: PointerGesture, onLine: boolean): boolean {
    if (!onLine) return false;
    this.clearTransientMessage();
    const from = this.cursorLine;
    const selection = this.selectedHunk;
    if (
      gesture.extend &&
      from !== undefined &&
      selection?.path === target.path &&
      selection.hunkId === target.hunkId
    ) {
      this.extendLineSelection((target.lineIndex ?? from) - from);
    } else this.setCursor(target);
    this.actions.requestRender();
    return true;
  }

  private clickTarget(target: CursorRow, line: boolean, onLine: boolean): boolean {
    this.clearTransientMessage();
    if (target.hunkId === undefined) {
      const index = this.files().findIndex((file) => file.path === target.path);
      if (index < 0) return false;
      this.select(index);
      this.toggleExpanded();
    } else if (!onLine) {
      this.clickHunkHeader(target.path, target.hunkId, line);
    }
    this.actions.requestRender();
    return true;
  }

  private clickHunkHeader(path: string, hunkId: string, line: boolean): void {
    const header = { path, hunkId };
    const stop =
      !line ||
      cursorRows(this.cursorFiles()).some(
        (row) => row.path === path && row.hunkId === hunkId && row.lineIndex === undefined,
      );
    this.setCursor(stop ? header : { ...header, lineIndex: 0 });
    if (line && this.options.hunkStops && stop) this.toggleHunk(hunkId);
  }

  protected startNote(): void {
    const current = this.currentHunk();
    if (!current) {
      this.setMessage("Select a hunk first (n/N), then press c.", "warning");
      return;
    }
    const input = new Input();
    const target = {
      input,
      path: current.file.path,
      hunkId: current.hunk.id,
      range: hunkRangeText(current.hunk),
    };
    input.onSubmit = (value) => {
      this.noteInput = undefined;
      const text = value.replaceAll(/\s+/gu, " ").trim();
      if (text.length === 0) {
        this.setMessage("Empty note discarded.");
        return;
      }
      this.actions.addNote?.(current.file, current.hunk, text);
    };
    input.onEscape = () => {
      this.noteInput = undefined;
      this.setMessage("Note cancelled.");
    };
    this.noteInput = target;
  }

  protected reveal(): void {
    const file = this.selectedFile();
    if (!file) return;
    if (!isSensitiveFile(file)) {
      this.setMessage("This file is not on the sensitive list; its contents are already shown.");
      return;
    }
    if (this.revealed.has(file.path)) {
      this.setMessage("Contents already shown.");
      return;
    }
    const path = file.path;
    this.revealed.add(path);
    this.expanded.add(path);
    this.ensureBody(path);
    this.setMessage(`Showing ${path} until this view closes.`, "warning");
    this.dropCachedBlocks(path);
  }

  protected cursorTarget(): AskTarget | undefined {
    const current = this.currentHunk();
    if (current) {
      const shown = this.currentDisplayHunk();
      const cursor = this.lineCursor();
      const selected = shown && cursor ? selectedLineIndexes(shown.hunk, cursor) : [];
      const first = selected[0];
      const last = selected.at(-1);
      if (shown && first !== undefined && last !== undefined) {
        return { file: shown.file, hunk: shown.hunk, lines: { first, last } };
      }
      return { file: current.file, hunk: current.hunk };
    }
    const file = this.selectedFile();
    return file ? { file } : undefined;
  }

  protected withTarget(action: ((target: AskTarget) => void) | undefined): void {
    if (!action) return;
    const target = this.cursorTarget();
    if (target) action(target);
    else this.setMessage("No file selected.");
  }

  handleKey(data: string): void {
    const actions = this.actions;
    if (actions.isToggleKey(data)) {
      this.noteInput = undefined;
      actions.close();
      return;
    }
    if (this.noteInput) {
      this.noteInput.input.handleInput(data);
      actions.requestRender();
      return;
    }
    const action = actionFor(this.keys, data);
    if (action === "back" && matchesKey(data, "escape") && this.helpOpen) {
      this.helpOpen = false;
      actions.requestRender();
      return;
    }
    if (action === "back" || actions.isFocusKey(data)) {
      actions.unfocus();
      return;
    }
    this.clearTransientMessage();
    if (action === undefined) return;
    ChangesView.keyHandlers[action](this, this.cursorMode === "line");
    actions.requestRender();
  }

  private stepCursor(line: boolean, delta: 1 | -1): void {
    if (line) this.moveCursor(delta);
    else this.select(this.selectedIndex + delta);
  }

  private toggleAtCursor(line: boolean): void {
    if (this.selectedItem !== undefined) {
      this.toggleItem(this.selectedItem);
      return;
    }
    if (line && this.options.enterFolds !== false) {
      this.toggleLine();
      return;
    }
    const header = line ? this.headerHunkId() : undefined;
    if (header !== undefined) this.toggleHunk(header);
    else this.toggleExpanded();
  }

  private pageBy(line: boolean, direction: 1 | -1): void {
    const amount = direction * this.page();
    if (line) this.moveCursor(amount);
    else this.scroller?.scrollBy(amount);
  }

  private jumpToFirst(line: boolean): void {
    if (line) this.moveCursor(-Number.MAX_SAFE_INTEGER);
    else this.select(0);
    this.scroller?.scrollTo(0);
  }

  private jumpToLast(line: boolean): void {
    if (line) this.moveCursor(Number.MAX_SAFE_INTEGER);
    else this.select(this.files().length - 1);
    this.scroller?.scrollTo(Number.MAX_SAFE_INTEGER);
  }

  private askOrSendNotes(): void {
    const actions = this.actions;
    if (actions.sendNotes && (this.notes?.notes.length ?? 0) > 0) actions.sendNotes();
    else this.withTarget(actions.ask);
  }

  private static readonly keyHandlers = {
    extendDown: (view) => {
      view.extendLineSelection(1);
    },
    extendUp: (view) => {
      view.extendLineSelection(-1);
    },
    down: (view, line) => {
      view.stepCursor(line, 1);
    },
    up: (view, line) => {
      view.stepCursor(line, -1);
    },
    fileDown: (view) => {
      view.select(view.selectedIndex + 1);
    },
    fileUp: (view) => {
      view.select(view.selectedIndex - 1);
    },
    toggle: (view, line) => {
      view.toggleAtCursor(line);
    },
    toggleItems: (view) => {
      view.toggleFileItems();
    },
    pageDown: (view, line) => {
      view.pageBy(line, 1);
    },
    pageUp: (view, line) => {
      view.pageBy(line, -1);
    },
    first: (view, line) => {
      view.jumpToFirst(line);
    },
    last: (view, line) => {
      view.jumpToLast(line);
    },
    wider: (view) => {
      view.actions.resizeBy(KEYBOARD_RESIZE_STEP);
    },
    narrower: (view) => {
      view.actions.resizeBy(-KEYBOARD_RESIZE_STEP);
    },
    refresh: (view) => {
      view.actions.refresh();
    },
    help: (view) => {
      view.helpOpen = !view.helpOpen;
    },
    nextHunk: (view) => {
      view.moveHunk(1);
    },
    previousHunk: (view) => {
      view.moveHunk(-1);
    },
    nextFinding: (view) => {
      view.moveFinding(1);
    },
    previousFinding: (view) => {
      view.moveFinding(-1);
    },
    ask: (view) => {
      view.askOrSendNotes();
    },
    copy: (view) => {
      view.withTarget(view.actions.copy);
    },
    note: (view) => {
      view.startNote();
    },
    cycleSource: (view) => {
      view.actions.cycleSource?.();
    },
    olderTurn: (view) => {
      view.actions.stepTurn?.(-1);
    },
    newerTurn: (view) => {
      view.actions.stepTurn?.(1);
    },
    review: (view) => {
      view.actions.startReview?.();
    },
    reveal: (view) => {
      view.reveal();
    },
    toggleWrap: (view) => {
      view.actions.toggleWrap?.();
    },
  } satisfies Record<KeyAction, KeyHandler>;
}
