import { propertiesWhen } from "../../lib/runtime-values.ts";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { sanitizeTerminalText as safe } from "../../lib/changes/terminal-text.ts";
import { renderDiffFile } from "../../lib/changes/render/diff-render.ts";
import { createHighlight } from "../../lib/changes/render/highlight.ts";
import type { FileBodyRenderer } from "../../lib/changes/view/changes-view.ts";
import type { ResolvedReviewConfig } from "../core/types.ts";
import type { ReviewInput } from "./review-input.ts";
import { SPLIT_TOGGLE_KEY } from "./review-keys.ts";
import { locationOf } from "./review-view-comments.ts";
import {
  chatBodyLines,
  fullWidthLine,
  rangeLabel,
  REVIEW_CHAT_SPLIT_MIN_WIDTH,
  reviewHeaderLine,
} from "./review-view-format.ts";
import type { ReviewContext } from "./review-view-state.ts";
import { renderToolEntry } from "./review-view-tools.ts";

export function createFileBodyRenderer(config: ResolvedReviewConfig): FileBodyRenderer {
  return (file, width, bodyStyler, layout) =>
    renderDiffFile(
      file,
      {
        mode: layout?.mode ?? "unified",
        width,
        highlight: createHighlight({
          config: config.highlight,
          filePath: file.path,
          diffLines: file.hunks.reduce((total, hunk) => total + hunk.lines.length, 0),
        }),
        fold: (hunkId) => layout?.fold(hunkId) ?? false,
        foldReason: (hunkId) => layout?.foldReason(hunkId),
      },
      bodyStyler,
    ).slice(1);
}

export function outdatedCount(ctx: ReviewContext): number {
  return ctx.record.comments.filter((entry) => locationOf(ctx, entry).status === "outdated").length;
}

export function statusLine(ctx: ReviewContext): string {
  const files = ctx.changes.files();
  const file = ctx.changes.selectedFile();
  const hunks = file ? (ctx.changes.visibleHunks(file) ?? []) : [];
  const at = hunks.findIndex((hunk) => hunk.id === ctx.changes.selectedHunk?.hunkId);
  const outdated = outdatedCount(ctx);
  const comments = ctx.record.comments.length;
  const parts = [
    `${file ? ctx.changes.selectedIndex + 1 : 0}/${files.length} files`,
    `${at + 1}/${hunks.length} hunks`,
    `${ctx.record.cursor.reviewedHunkIds.length} reviewed`,
    outdated > 0 ? `${comments} comments (${outdated} outdated)` : `${comments} comments`,
    ctx.mode,
  ];
  const found = ctx.changes.searchState;
  if (found) {
    parts.push(
      found.matches.length === 0
        ? `search “${safe(found.query)}”: no matches`
        : `search “${safe(found.query)}”: ${found.index + 1}/${found.matches.length}`,
    );
  }
  return ctx.theme.fg("muted", parts.join(" · "));
}

export function commentTargetLine(ctx: ReviewContext): string {
  const position = ctx.commentDraft?.position ?? ctx.changes.commentPosition();
  if (!position) return ctx.theme.fg("dim", "No line selected · j/k or ↑/↓ line");
  return ctx.theme.fg(
    "dim",
    `Target ${safe(position.path)}:${rangeLabel(position)} ${position.side}`,
  );
}

type FrameLayout = {
  contentWidth: number;
  splitChat: boolean;
  chatWidth: number;
  diffWidth: number;
  diffVisible: boolean;
};

type InputSection = { inputLines: string[]; hintLineOne: string; hintLineTwo: string };

function frameLayout(ctx: ReviewContext, width: number): FrameLayout {
  const contentWidth = Math.max(1, width);
  const splitChat = ctx.chatOpen && contentWidth >= REVIEW_CHAT_SPLIT_MIN_WIDTH;
  const chatWidth = splitChat ? Math.max(40, Math.floor(contentWidth * 0.4)) : contentWidth;
  return {
    contentWidth,
    splitChat,
    chatWidth,
    diffWidth: splitChat ? contentWidth - chatWidth - 1 : contentWidth,
    diffVisible: splitChat || ctx.focus === "review",
  };
}

function frameModelOf(ctx: ReviewContext) {
  const model = ctx.chat?.status.model ?? ctx.options.chatModel;
  const thinkingLevel = ctx.chat?.status.thinkingLevel ?? ctx.options.chatThinkingLevel;
  if (!model && !thinkingLevel) return undefined;
  const [provider, ...rest] = (model ?? "").split("/");
  const identifier = rest.join("/");
  return {
    label: identifier !== "" ? identifier : (model ?? ""),
    ...propertiesWhen(identifier && provider, () => ({ provider })),
    ...propertiesWhen(thinkingLevel, () => ({ thinkingLevel })),
  };
}

function framedInput(ctx: ReviewContext, contentWidth: number, input: ReviewInput): string[] {
  const frameModel = frameModelOf(ctx);
  return ctx.frameAdapter.frame({
    width: contentWidth,
    ...input.render(ctx.frameAdapter.editorWidth(contentWidth)),
    cwd: ctx.options.reviewRoot,
    uiTheme: ctx.theme,
    ...propertiesWhen(frameModel, () => ({ model: frameModel })),
  });
}

function commentInputSection(
  ctx: ReviewContext,
  contentWidth: number,
  draftPosition: NonNullable<ReviewContext["commentDraft"]>["position"],
): InputSection {
  return {
    inputLines: framedInput(ctx, contentWidth, ctx.commentInput),
    hintLineOne: "Comment · Enter submit · Shift+Enter newline · Tab path · Esc cancel",
    hintLineTwo:
      draftPosition.startLine === undefined
        ? "Comment attaches only to the selected visible line"
        : `Comment attaches to selected lines ${rangeLabel(draftPosition)} on ${draftPosition.side}`,
  };
}

function chatInputSection(ctx: ReviewContext, contentWidth: number): InputSection {
  return {
    inputLines: framedInput(ctx, contentWidth, ctx.chatInput),
    hintLineOne:
      "Ask agent · Enter ask · Shift+Enter newline · Ctrl+O tool output · Shift+Tab review · Esc close chat",
    hintLineTwo:
      "Context: selected file, side, line, focused row, and current hunk only · /model /effort /reload act on the chat",
  };
}

function inactiveInputSection(ctx: ReviewContext): InputSection {
  return {
    inputLines: [
      ctx.theme.fg(
        "dim",
        "Input inactive · c writes a review comment · a asks in a side chat (the diff stays out of the main conversation)",
      ),
    ],
    hintLineOne: `Shift+↑/↓ select lines · ←/→ file · PgUp/PgDn page${ctx.chatOpen ? " · Tab focus chat · Ctrl+O tool output" : ""}`,
    hintLineTwo: `+/- context · c comment · a ask · / search · >/< match · ${SPLIT_TOGGLE_KEY} split · m reviewed · e/E editor · S finish · q save`,
  };
}

function inputSection(ctx: ReviewContext, contentWidth: number): InputSection {
  if (ctx.commentDraft) return commentInputSection(ctx, contentWidth, ctx.commentDraft.position);
  if (ctx.focus === "chat") return chatInputSection(ctx, contentWidth);
  return inactiveInputSection(ctx);
}

function chatModelStatus(ctx: ReviewContext): string | undefined {
  if (ctx.frameAdapter.available || !ctx.chatOpen || !ctx.chat) return undefined;
  const text = [ctx.chat.status.model?.split("/").at(-1), ctx.chat.status.thinkingLevel]
    .filter((part): part is string => Boolean(part))
    .join(" · ");
  return text || undefined;
}

function hintOneRow(ctx: ReviewContext, hintLineOne: string, contentWidth: number): string {
  const left = ctx.theme.fg("dim", hintLineOne);
  const status = chatModelStatus(ctx);
  if (!status) return left;
  const right = ctx.theme.fg("muted", status);
  const gap = contentWidth - visibleWidth(left) - visibleWidth(right);
  if (gap < 2) return left;
  return `${left}${" ".repeat(gap)}${right}`;
}

function footerLines(ctx: ReviewContext, layout: FrameLayout, status: string): string[] {
  const input = inputSection(ctx, layout.contentWidth);
  const hintRow = hintOneRow(ctx, input.hintLineOne, layout.contentWidth);
  const message = ctx.changes.message;
  const messageRows =
    !layout.diffVisible && message
      ? [truncateToWidth(ctx.styler.fg(message.color, message.text), layout.contentWidth)]
      : [];
  return [
    ...messageRows,
    status,
    ...input.inputLines,
    hintRow,
    ctx.theme.fg("dim", input.hintLineTwo),
  ];
}

function placeDiffArea(
  ctx: ReviewContext,
  layout: FrameLayout,
  footer: readonly string[],
): string[] {
  const viewHeader = layout.diffVisible
    ? ctx.changes.renderHeader(layout.diffWidth, ctx.focus === "review").slice(1)
    : [];
  const room = Math.max(0, ctx.terminalRows - 1 - footer.length);
  const headerRows = viewHeader.slice(0, room);
  ctx.lastBodyHeight = Math.max(0, room - headerRows.length);
  const titleRows = ctx.terminalRows > 0 ? 1 : 0;
  ctx.diffArea = layout.diffVisible
    ? {
        headerTop: titleRows,
        top: titleRows + headerRows.length,
        rows: ctx.lastBodyHeight,
        width: layout.diffWidth,
      }
    : undefined;
  return headerRows;
}

function followCursor(ctx: ReviewContext, bodyLength: number): void {
  const cursorRow = ctx.changes.selectionRow();
  if (ctx.lastBodyHeight > 0) {
    const covered = ctx.changes.pinnedRowCount(ctx.scrollTop, ctx.lastBodyHeight);
    if (cursorRow < ctx.scrollTop + covered) {
      ctx.scrollTop = ctx.changes.topShowing(cursorRow, ctx.lastBodyHeight);
    } else if (cursorRow >= ctx.scrollTop + ctx.lastBodyHeight) {
      ctx.scrollTop = cursorRow - ctx.lastBodyHeight + 1;
    }
  }
  ctx.scrollTop = Math.max(
    0,
    Math.min(Math.max(0, bodyLength - ctx.lastBodyHeight), ctx.scrollTop),
  );
}

function visibleDiffRows(ctx: ReviewContext, body: readonly string[]): string[] {
  const visibleDiff = body.slice(ctx.scrollTop, ctx.scrollTop + ctx.lastBodyHeight);
  if (ctx.scrollTop > 0) {
    ctx.changes.stickyRows(ctx.scrollTop, ctx.lastBodyHeight).forEach((row, index) => {
      if (index < visibleDiff.length) visibleDiff[index] = row;
    });
  }
  return visibleDiff;
}

function bodyRows(
  ctx: ReviewContext,
  layout: FrameLayout,
  headerRows: readonly string[],
  visibleDiff: readonly string[],
): string[] {
  const diffRows = visibleDiff.map((line) => fullWidthLine(line, layout.contentWidth));
  if (!ctx.chatOpen || !ctx.chat) return diffRows;
  const chatBody = chatBodyLines(
    ctx.chat,
    layout.chatWidth,
    ctx.lastBodyHeight + headerRows.length,
    ctx.focus === "chat",
    ctx.theme,
    ctx.markdownTheme,
    (entry, toolWidth) => renderToolEntry(ctx, entry, toolWidth),
    ctx.chatScrollOffset,
  );
  ctx.chatScrollOffset = chatBody.offset;
  const visibleChat = chatBody.lines;
  if (layout.splitChat) {
    return [...headerRows, ...visibleDiff].map(
      (line, index) =>
        `${fullWidthLine(line, layout.diffWidth)}${ctx.theme.fg("dim", "│")}${fullWidthLine(visibleChat[index] ?? "", layout.chatWidth)}`,
    );
  }
  if (ctx.focus === "chat")
    return visibleChat.map((line) => fullWidthLine(line, layout.contentWidth));
  return diffRows;
}

function chatFocusLabel(ctx: ReviewContext): string {
  if (!ctx.chatOpen) return "";
  return ctx.focus === "chat" ? " · Chat [FOCUSED]" : " · Chat open";
}

function frameHeader(ctx: ReviewContext, layout: FrameLayout, hiddenBelow: number): string {
  const scroll =
    layout.diffVisible && (ctx.scrollTop > 0 || hiddenBelow > 0)
      ? `↑${ctx.scrollTop} ↓${hiddenBelow}`
      : undefined;
  const reviewFocus = ctx.focus === "review" ? "Review [FOCUSED]" : "Review";
  return reviewHeaderLine({
    view: ctx.options,
    width: layout.contentWidth,
    theme: ctx.theme,
    focus: `${reviewFocus}${chatFocusLabel(ctx)}`,
    ...propertiesWhen(scroll, () => ({ scroll })),
    now: ctx.now(),
  });
}

export function renderReviewFrame(ctx: ReviewContext, width: number): string[] {
  const layout = frameLayout(ctx, width);
  const { contentWidth } = layout;
  ctx.terminalRows = ctx.tui.terminal.rows;
  const status = `${statusLine(ctx)} · ${commentTargetLine(ctx)}`;
  const footer = footerLines(ctx, layout, status);
  const headerRows = placeDiffArea(ctx, layout, footer);
  const body = ctx.changes.renderBody(layout.diffWidth, ctx.focus === "review");
  followCursor(ctx, body.length);
  const visibleDiff = visibleDiffRows(ctx, body);
  const hiddenBelow = Math.max(0, body.length - (ctx.scrollTop + visibleDiff.length));
  while (visibleDiff.length < ctx.lastBodyHeight) visibleDiff.push("");
  const visibleBody = bodyRows(ctx, layout, headerRows, visibleDiff);
  const chatReplacesHeader = ctx.chatOpen && ctx.chat && (layout.splitChat || ctx.focus === "chat");
  const leading = chatReplacesHeader ? [] : headerRows;
  const header = frameHeader(ctx, layout, hiddenBelow);
  const footerRows = footer.slice(0, Math.max(0, ctx.terminalRows - 1));
  return [
    ...(ctx.terminalRows > 0 ? [fullWidthLine(header, contentWidth)] : []),
    ...leading.map((line) => fullWidthLine(line, contentWidth)),
    ...visibleBody,
    ...footerRows.map((line) => fullWidthLine(line, contentWidth)),
  ];
}
