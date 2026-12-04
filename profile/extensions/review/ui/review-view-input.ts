import { matchesKey, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import { launchEditorProject } from "../core/editor-launch.ts";
import { actionFor } from "../../lib/changes/view/keys.ts";
import { REVIEW_KEYS, SPLIT_TOGGLE_KEY } from "./review-keys.ts";
import { editCurrentHunk, guarded, moveFile, search } from "./review-view-actions.ts";
import { closeChat, openChat } from "./review-view-chat.ts";
import { markReviewed, startComment, stopComment } from "./review-view-comments.ts";
import { collapseContext, expandContext } from "./review-view-context.ts";
import { finish } from "./review-view-lifecycle.ts";
import { notify, setFocus, type ReviewContext } from "./review-view-state.ts";
import { toggleToolExpansion } from "./review-view-tools.ts";

type ReviewKeyAction = (ctx: ReviewContext) => void;

const REVIEW_KEY_ACTIONS: ReadonlyMap<string, ReviewKeyAction> = new Map<string, ReviewKeyAction>([
  ["c", startComment],
  ["a", openChat],
  ["e", (ctx) => void guarded(ctx, () => editCurrentHunk(ctx))],
  [
    "E",
    (ctx) =>
      void guarded(ctx, () =>
        launchEditorProject(
          ctx.config.editor,
          ctx.options.reviewRoot,
          ctx.tui,
          ctx.options.spawnEditor,
        ),
      ),
  ],
  ["m", markReviewed],
  ["S", (ctx) => void guarded(ctx, () => finish(ctx))],
  ["/", (ctx) => void guarded(ctx, () => search(ctx))],
  [
    ">",
    (ctx) => {
      ctx.changes.moveSearchMatch(1);
    },
  ],
  [
    "<",
    (ctx) => {
      ctx.changes.moveSearchMatch(-1);
    },
  ],
  ["+", (ctx) => void guarded(ctx, () => expandContext(ctx))],
  ["-", collapseContext],
  [SPLIT_TOGGLE_KEY, toggleSplit],
  [
    "t",
    (ctx) => {
      notify(ctx, "Type information from review is planned for a later phase.", "info");
    },
  ],
]);

function toggleSplit(ctx: ReviewContext): void {
  ctx.mode = ctx.mode === "unified" ? "split" : "unified";
  ctx.changes.invalidate();
}

function handleDraftKey(ctx: ReviewContext, data: string): void {
  if (matchesKey(data, "escape") && !ctx.commentInput.isShowingAutocomplete()) {
    stopComment(ctx);
    return;
  }
  ctx.commentInput.handleInput(data);
  if (ctx.commentDraft)
    ctx.commentDraft = { ...ctx.commentDraft, body: ctx.commentInput.getText() };
  ctx.tui.requestRender();
}

function scrollChat(ctx: ReviewContext, direction: 1 | -1): void {
  const page = Math.max(1, ctx.lastBodyHeight - 2);
  ctx.chatScrollOffset =
    direction > 0 ? ctx.chatScrollOffset + page : Math.max(0, ctx.chatScrollOffset - page);
  ctx.tui.requestRender();
}

function handleChatKey(ctx: ReviewContext, data: string): void {
  if (matchesKey(data, "shift+tab")) setFocus(ctx, "review");
  else if (matchesKey(data, "escape") && !ctx.chatInput.isShowingAutocomplete()) closeChat(ctx);
  else if (matchesKey(data, "pageUp")) scrollChat(ctx, 1);
  else if (matchesKey(data, "pageDown")) scrollChat(ctx, -1);
  else {
    ctx.chatInput.handleInput(data);
    ctx.tui.requestRender();
  }
}

function handleReviewCommandKey(ctx: ReviewContext, data: string): void {
  const action = REVIEW_KEY_ACTIONS.get(data);
  if (action) action(ctx);
  else if (matchesKey(data, "right")) moveFile(ctx, 1);
  else if (matchesKey(data, "left")) moveFile(ctx, -1);
  else ctx.changes.handleKey(data);
  ctx.tui.requestRender();
}

export function handleReviewKey(ctx: ReviewContext, data: string): void {
  if (ctx.closed) return;
  if (ctx.commentDraft) {
    handleDraftKey(ctx, data);
    return;
  }
  if (matchesKey(data, "ctrl+o") && ctx.chatOpen) {
    toggleToolExpansion(ctx);
    return;
  }
  if (ctx.focus === "chat") {
    handleChatKey(ctx, data);
    return;
  }
  if ((matchesKey(data, "tab") || matchesKey(data, "shift+tab")) && ctx.chatOpen) {
    setFocus(ctx, "chat");
    return;
  }
  if (actionFor(REVIEW_KEYS, data) === "back") {
    ctx.changes.handleKey(data);
    ctx.tui.requestRender();
    return;
  }
  if (ctx.busy) return;
  handleReviewCommandKey(ctx, data);
}

type DiffArea = NonNullable<ReviewContext["diffArea"]>;

function continueSelection(
  ctx: ReviewContext,
  area: DiffArea,
  event: TuiMouseEvent,
): TuiMouseEventResult {
  if (event.type === "release") {
    ctx.selecting = false;
    return { handled: true };
  }
  const visible = Math.max(-1, Math.min(area.rows, event.y - area.top));
  ctx.changes.pointer({ kind: "drag", row: ctx.scrollTop + visible });
  return { handled: true };
}

function isOnDiff(area: DiffArea, event: TuiMouseEvent): boolean {
  return event.x < area.width && event.y >= area.headerTop && event.y < area.top + area.rows;
}

function pressDiff(
  ctx: ReviewContext,
  event: TuiMouseEvent,
  row: number | undefined,
  usable: boolean,
): TuiMouseEventResult {
  const onLine =
    usable && row !== undefined && ctx.changes.pointer({ kind: "press", row, extend: event.shift });
  if (!onLine) return { handled: true, render: false };
  ctx.selecting = true;
  if (ctx.focus !== "review") setFocus(ctx, "review");
  return { handled: true, capture: true, render: true };
}

function clickDiff(
  ctx: ReviewContext,
  row: number | undefined,
  usable: boolean,
): TuiMouseEventResult {
  if (!usable) return { handled: true, render: false };
  if (ctx.focus !== "review") setFocus(ctx, "review");
  if (row !== undefined) ctx.changes.pointer({ kind: "click", row });
  return { handled: true, render: true };
}

export function handleReviewMouse(
  ctx: ReviewContext,
  event: TuiMouseEvent,
): TuiMouseEventResult | undefined {
  const area = ctx.diffArea;
  if (ctx.closed || !area) return undefined;
  if (ctx.selecting && (event.type === "drag" || event.type === "release")) {
    return continueSelection(ctx, area, event);
  }
  if (event.button !== "left" || (event.type !== "press" && event.type !== "click")) {
    return undefined;
  }
  if (!isOnDiff(area, event)) return undefined;
  const visible = event.y - area.top;
  const row = visible >= 0 ? ctx.scrollTop + visible : undefined;
  const usable = !ctx.commentDraft && !ctx.busy;
  if (event.type === "press") return pressDiff(ctx, event, row, usable);
  return clickDiff(ctx, row, usable);
}
