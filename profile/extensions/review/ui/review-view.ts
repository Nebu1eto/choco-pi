import type { Theme } from "@earendil-works/pi-coding-agent";
import type { TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { hunkWithExpandedContext } from "../core/expand.ts";
import { ChangesView, type PaneActions } from "../../lib/changes/view/changes-view.ts";
import { actionFor } from "../../lib/changes/view/keys.ts";
import { changedLineMatches } from "../../lib/changes/view/line-cursor.ts";
import type { PaneStyler } from "../../lib/changes/view/rows.ts";
import type { PaneScroller } from "../../lib/changes/view/surface.ts";
import { ReviewInput } from "./review-input.ts";
import { REVIEW_HELP_LINES, REVIEW_KEY_HINT, REVIEW_KEYS } from "./review-keys.ts";
import {
  applyStoreState,
  copySelection,
  placeInitialCursor,
  refresh,
  reloadFindings,
} from "./review-view-actions.ts";
import { createChatCommands, submitChat } from "./review-view-chat.ts";
import {
  annotations,
  fileTrailer,
  foldReason,
  followComments,
  riskBadges,
  riskOrder,
  rowDetails,
  submitComment,
  trailer,
} from "./review-view-comments.ts";
import { restoreCommentContext } from "./review-view-context.ts";
import { failureLine, reviewEditorTheme, reviewViewHeights } from "./review-view-format.ts";
import { handleReviewKey, handleReviewMouse } from "./review-view-input.ts";
import { fallbackFrame, leave, renderFailed } from "./review-view-lifecycle.ts";
import { createFileBodyRenderer, renderReviewFrame } from "./review-view-render.ts";
import {
  createReviewSession,
  notify,
  type ReviewContext,
  type ReviewSession,
} from "./review-view-state.ts";
import type { OpenReviewViewOptions, ReviewViewResult } from "./review-view-types.ts";

export type {
  OpenReviewViewOptions,
  RevealedFile,
  RevealFile,
  ReviewFindings,
  ReviewViewDependencies,
  ReviewViewHost,
  ReviewViewResult,
} from "./review-view-types.ts";
export { FINISH_WAIT_MS, LEAVE_SAVE_MS } from "./review-view-types.ts";
export {
  COLLAPSED_TOOL_RENDER_WIDTH,
  composeSessionReviewInstruction,
  formatRelativeTime,
  HIDDEN_FILE_HINT,
  REVIEW_CHAT_SPLIT_MIN_WIDTH,
  REVIEW_CHROME_ROWS,
  reviewViewHeights,
  targetIncludesWorkingTree,
  type ReviewViewHeights,
} from "./review-view-format.ts";

function paneStyler(session: ReviewSession, theme: Theme): PaneStyler {
  const diffStyler = session.options.styler;
  const styler: PaneStyler = {
    fg: (color, text) => theme.fg(color, text),
    bold: (text) => theme.bold(text),
    inverse: (text) => diffStyler.inverse(text),
  };
  if (diffStyler.bg) styler.bg = diffStyler.bg.bind(diffStyler);
  if (diffStyler.getFgAnsi) styler.getFgAnsi = diffStyler.getFgAnsi.bind(diffStyler);
  if (diffStyler.getBgAnsi) styler.getBgAnsi = diffStyler.getBgAnsi.bind(diffStyler);
  if (diffStyler.getColorMode) styler.getColorMode = diffStyler.getColorMode.bind(diffStyler);
  return styler;
}

type ReviewComponent = {
  render(width: number): string[];
  invalidate(): void;
  handleInput(data: string): void;
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined;
};

function reviewPaneActions(tui: TUI, context: () => ReviewContext): PaneActions {
  return {
    unfocus: () => {
      leave(context());
    },
    close: () => {
      leave(context());
    },
    resizeBy: () => {},
    refresh: () => {
      void refresh(context(), "manual");
    },
    requestRender: () => {
      tui.requestRender();
    },
    isToggleKey: () => false,
    isFocusKey: () => false,
    copy: (target) => {
      copySelection(context(), target);
    },
  };
}

function reviewChangesView(
  session: ReviewSession,
  styler: ReturnType<typeof paneStyler>,
  actions: PaneActions,
  context: () => ReviewContext,
): ChangesView {
  return new ChangesView({
    store: session.store,
    styler,
    actions,
    renderFileBody: createFileBodyRenderer(session.config),
    keyHint: REVIEW_KEY_HINT,
    helpLines: REVIEW_HELP_LINES,
    keepMessages: true,
    keys: REVIEW_KEYS,
    title: "Review",
    cursor: "line",
    fileOrder: (files) => riskOrder(context(), files),
    rowBadges: (path) => riskBadges(context(), path),
    foldReason: (hunkId) => foldReason(context(), hunkId),
    reviewedHunks: () => new Set(session.record.cursor.reviewedHunkIds),
    mode: () => session.mode,
    search: (query) => changedLineMatches(session.store.model().files, query),
    expandContext: (hunk) => hunkWithExpandedContext(hunk, session.expansions.get(hunk.id)),
    annotations: (path, hunks, width) => annotations(context(), path, hunks, width),
    fileTrailer: (path, hunks, width) => fileTrailer(context(), path, hunks, width),
    rowDetails: (path, expanded) => rowDetails(context(), path, expanded),
    trailer: (width) => trailer(context(), width),
  });
}

function initialViewState(session: ReviewSession) {
  return {
    busy: false,
    phase: { kind: "open" } as const,
    tokens: 0,
    saveFailedFor: undefined,
    chatOpen: false,
    focus: "review" as const,
    lastBodyHeight: reviewViewHeights(session.terminalRows).bodyHeight,
    scrollTop: 0,
    diffArea: undefined,
    selecting: false,
    lastRevision: -1,
    seenHunks: new Set<string>(),
    seenFiles: new Set<string>(),
    seenTools: new Set<string>(),
    toolViews: new Map(),
    builtInToolDefinitions: new Map(),
    toolsExpanded: false,
    chatScrollOffset: 0,
    contextRestore: 0,
    renderFailure: undefined,
  };
}

function wireReviewControls(ctx: ReviewContext): void {
  const scroller: PaneScroller = {
    top: () => ctx.scrollTop,
    viewportHeight: () => ctx.lastBodyHeight,
    scrollTo: (top) => {
      ctx.scrollTop = Math.max(0, top);
    },
    scrollBy: (lines) => {
      ctx.scrollTop = Math.max(0, ctx.scrollTop + lines);
    },
  };
  ctx.changes.attachScroller(scroller);
  ctx.commentInput.onSubmit = (body) => {
    submitComment(ctx, body);
  };
  ctx.chatInput.onSubmit = (question) => {
    submitChat(ctx, question);
  };
}

function startReviewView(session: ReviewSession, ctx: ReviewContext): void {
  const { tui } = ctx;
  followComments(ctx);
  restoreCommentContext(ctx);
  session.afterWork = () => {
    if (session.closed) return;
    followComments(ctx);
    tui.requestRender();
  };
  applyStoreState(ctx);
  placeInitialCursor(ctx);
  session.unsubscribeStore = session.store.subscribe(() => {
    if (session.closed) return;
    applyStoreState(ctx);
    tui.requestRender();
  });
  void reloadFindings(ctx);
}

function mountReviewView(
  session: ReviewSession,
  tui: TUI,
  theme: Theme,
  done: (result: ReviewViewResult | undefined) => void,
): ReviewComponent {
  const { options } = session;
  session.terminalRows = tui.terminal.rows;
  const styler = paneStyler(session, theme);
  const context = (): ReviewContext => ctx;
  const changes = reviewChangesView(session, styler, reviewPaneActions(tui, context), context);
  session.view = changes;
  session.repaint = () => {
    tui.requestRender();
  };

  const editorTheme = reviewEditorTheme(theme);
  const commentInput = new ReviewInput(tui, editorTheme, { root: options.reviewRoot });
  const chatCommands = createChatCommands(session);
  const chatInput = new ReviewInput(tui, editorTheme, {
    root: options.reviewRoot,
    commands: chatCommands,
  });

  const ctx: ReviewContext = Object.assign(session, {
    tui,
    theme,
    done,
    styler,
    changes,
    commentInput,
    chatInput,
    chatCommands,
    ...initialViewState(session),
  });
  wireReviewControls(ctx);
  startReviewView(session, ctx);
  return guardedComponent(ctx);
}
function guardedComponent(ctx: ReviewContext): ReviewComponent {
  const invalidate = () => {
    ctx.changes.invalidate();
    ctx.commentInput.invalidate();
    ctx.chatInput.invalidate();
    for (const toolView of ctx.toolViews.values()) toolView.component.invalidate();
  };
  return {
    render: (width: number): string[] => {
      if (ctx.renderFailure) return fallbackFrame(ctx, width);
      try {
        return renderReviewFrame(ctx, width);
      } catch (error) {
        renderFailed(ctx, error);
        return fallbackFrame(ctx, width);
      }
    },
    invalidate: () => {
      if (ctx.renderFailure) return;
      try {
        invalidate();
      } catch (error) {
        renderFailed(ctx, error);
      }
    },
    handleInput: (data: string) => {
      if (ctx.renderFailure || ctx.closed) return;
      if (ctx.phase.kind !== "open") {
        if (actionFor(REVIEW_KEYS, data) === "back") {
          leave(ctx);
          return;
        }
        notify(
          ctx,
          ctx.phase.kind === "leaving"
            ? "Saving the review… q again leaves without saving."
            : "Finishing… q cancels.",
          "info",
        );
        try {
          ctx.tui.requestRender();
        } catch {}
        return;
      }
      try {
        handleReviewKey(ctx, data);
      } catch (error) {
        if (
          actionFor(REVIEW_KEYS, data) === "back" &&
          !ctx.commentDraft &&
          ctx.focus === "review"
        ) {
          leave(ctx);
        }
        notify(ctx, `That key failed: ${failureLine(error)}`, "error");
        try {
          ctx.tui.requestRender();
        } catch {}
      }
    },
    handleMouse: (event: TuiMouseEvent): TuiMouseEventResult | undefined => {
      if (ctx.renderFailure || ctx.closed || ctx.phase.kind !== "open") return undefined;
      try {
        return handleReviewMouse(ctx, event);
      } catch (error) {
        ctx.selecting = false;
        notify(ctx, `That click failed: ${failureLine(error)}`, "error");
        return { handled: true, render: true };
      }
    },
  };
}

export async function openReviewView(
  options: OpenReviewViewOptions,
): Promise<ReviewViewResult | undefined> {
  const session = await createReviewSession(options);
  try {
    return await options.host.custom<ReviewViewResult | undefined>(
      (tui, theme, _keybindings, done) => mountReviewView(session, tui, theme, done),
      {
        overlay: true,
        overlayOptions: () => ({
          width: "100%",
          maxHeight: reviewViewHeights(session.terminalRows).overlayMaxHeight,
          margin: 0,
        }),
        onHandle: (handle) => {
          session.overlayHandle = handle;
        },
      },
    );
  } finally {
    session.closed = true;
    session.unsubscribeStore?.();
    session.view?.dispose();
    session.store.dispose();
    session.unsubscribeChat?.();
    session.chat?.dispose();
  }
}
