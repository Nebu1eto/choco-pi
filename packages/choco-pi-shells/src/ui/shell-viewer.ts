import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  matchesKey,
  stripTerminalSequences,
  type TUI,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

import type {
  ShellStreamChunk,
  ShellSummary,
  ShellsManager,
  ShellViewerKeybindings,
} from "./shells-overlay.ts";

const POLL_MS = 200;
const DRAIN_POLL_MS = 10;
const READ_BYTES = 262_144;
export const SHELL_VIEWER_MAX_LINES = 2_000;
export const SHELL_VIEWER_MAX_CHARS = 262_144;
const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
export const TERMINAL_ESCAPE_PATTERN = new RegExp(
  String.raw`${ESC}(?:\[[0-?]*[ -/]*[@-~]|\][^${BEL}]*?(?:${BEL}|${ESC}\\)|[PX^_][\s\S]*?${ESC}\\|[@-_])`,
  "g",
);

type StreamName = "stdout" | "stderr";

interface StreamState {
  lines: string[];
  partial: string;
  retainedChars: number;
  hasOutput: boolean;
  truncated: boolean;
  cursor: number | undefined;
  endOffset: number;
  dropped: boolean;
  scroll: number;
  follow: boolean;
}

interface ViewerStreams {
  stdout: StreamState;
  stderr: StreamState;
}

interface ScrollPosition {
  scroll: number;
  follow: boolean;
}

interface ViewerLayout {
  commandLines: string[];
  paneRows: Record<StreamName, number>;
}

function followingAt(scroll: number, maxScroll: number): ScrollPosition {
  return { scroll, follow: scroll >= maxScroll };
}

function detachedTimeout(callback: () => void, delay: number): ReturnType<typeof setTimeout> {
  const timer = setTimeout(callback, delay);
  timer.unref?.();
  return timer;
}

function duration(shell: ShellSummary): string {
  const milliseconds = Math.max(0, (shell.endedAt ?? Date.now()) - shell.startedAt);
  const seconds = Math.floor(milliseconds / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s`;
}

export function sanitizeShellText(line: string): string {
  const stripped = stripTerminalSequences(line).replace(TERMINAL_ESCAPE_PATTERN, "");
  let visible = "";
  for (const character of stripped) {
    const code = character.codePointAt(0) ?? 0;
    if (code >= 0x20 && !(code >= 0x7f && code <= 0x9f)) visible += character;
  }
  return visible;
}

export type ShellTheme = Pick<Theme, "fg">;

export class ShellOutputViewer implements Component {
  private stream: StreamName = "stdout";
  private readonly streams: ViewerStreams = {
    stdout: {
      lines: [],
      partial: "",
      retainedChars: 0,
      hasOutput: false,
      truncated: false,
      cursor: undefined,
      endOffset: 0,
      dropped: false,
      scroll: 0,
      follow: true,
    },
    stderr: {
      lines: [],
      partial: "",
      retainedChars: 0,
      hasOutput: false,
      truncated: false,
      cursor: undefined,
      endOffset: 0,
      dropped: false,
      scroll: 0,
      follow: true,
    },
  };
  private shell: ShellSummary;
  private stopArmed = false;
  private closed = false;
  private evicted = false;
  private readNotice: string | undefined;
  private actionNotice: string | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private polling = false;
  private viewportRows = 3;

  private readonly tui: TUI;
  private readonly manager: ShellsManager;
  private readonly requesterId: string;
  private readonly theme: ShellTheme;
  private readonly done: (result: undefined) => void;
  private readonly keybindings: ShellViewerKeybindings | undefined;

  constructor(
    tui: TUI,
    manager: ShellsManager,
    requesterId: string,
    shell: ShellSummary,
    theme: ShellTheme,
    done: (result: undefined) => void,
    keybindings?: ShellViewerKeybindings,
  ) {
    this.tui = tui;
    this.manager = manager;
    this.requesterId = requesterId;
    this.shell = shell;
    this.theme = theme;
    this.done = done;
    this.keybindings = keybindings;
    this.poll();
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape") || matchesKey(data, "q")) {
      this.close();
      return;
    }
    if (matchesKey(data, "tab")) {
      this.switchPane();
      return;
    }
    if (matchesKey(data, "x")) {
      this.handleStopKey();
      return;
    }
    if (this.stopArmed) this.stopArmed = false;
    this.scrollActivePane(data);
  }

  private switchPane(): void {
    this.stopArmed = false;
    this.stream = this.stream === "stdout" ? "stderr" : "stdout";
    this.tui.requestRender();
  }

  private handleStopKey(): void {
    if (this.shell.state !== "running") return;
    if (!this.stopArmed) {
      this.stopArmed = true;
      this.tui.requestRender();
      return;
    }
    this.stopArmed = false;
    void this.manager
      .stop({ requesterId: this.requesterId, isAdmin: true, shellId: this.shell.shellId })
      .then((shell) => {
        this.shell = shell;
        this.actionNotice = undefined;
      })
      .catch((cause: unknown) => {
        this.actionNotice = `Stop failed: ${cause instanceof Error ? cause.message : String(cause)}`;
      })
      .finally(() => {
        this.tui.requestRender();
      });
  }

  private scrollPositionFor(
    data: string,
    scroll: number,
    maxScroll: number,
  ): ScrollPosition | undefined {
    if (this.key("tui.select.up", "up", data) || matchesKey(data, "k")) {
      return { scroll: Math.max(0, scroll - 1), follow: false };
    }
    if (this.key("tui.select.down", "down", data) || matchesKey(data, "j")) {
      return followingAt(Math.min(maxScroll, scroll + 1), maxScroll);
    }
    if (this.key("tui.select.pageUp", "pageUp", data) || matchesKey(data, "shift+up")) {
      return { scroll: Math.max(0, scroll - this.viewportRows), follow: false };
    }
    if (this.key("tui.select.pageDown", "pageDown", data) || matchesKey(data, "shift+down")) {
      return followingAt(Math.min(maxScroll, scroll + this.viewportRows), maxScroll);
    }
    if (matchesKey(data, "home")) return { scroll: 0, follow: false };
    if (matchesKey(data, "end")) return { scroll: maxScroll, follow: true };
    return undefined;
  }

  private scrollActivePane(data: string): void {
    const state = this.streams[this.stream];
    const maxScroll = Math.max(0, this.contentLines(state).length - this.viewportRows);
    const position = this.scrollPositionFor(data, state.scroll, maxScroll);
    if (position === undefined) return;
    state.scroll = position.scroll;
    state.follow = position.follow;
    this.tui.requestRender();
  }

  private layout(inner: number, notice: string | undefined): ViewerLayout {
    const maxHeight = Math.floor((this.tui.terminal.rows * 70) / 100);
    const showCommand = maxHeight >= 12;
    const contentRows = maxHeight - (notice || this.evicted ? 9 : 8);
    const commandLines = showCommand
      ? this.commandLines(inner, Math.max(1, Math.floor(contentRows / 3)))
      : [];
    const availableRows = Math.max(2, contentRows - commandLines.length);
    const activeRows = Math.min(availableRows - 1, Math.ceil((availableRows * 2) / 3));
    return {
      commandLines,
      paneRows: {
        stdout: this.stream === "stdout" ? activeRows : availableRows - activeRows,
        stderr: this.stream === "stderr" ? activeRows : availableRows - activeRows,
      },
    };
  }

  private statusNotice(notice: string | undefined): string | undefined {
    if (this.evicted) return this.theme.fg("warning", "Shell record evicted; output frozen.");
    if (notice) return this.theme.fg("error", notice);
    return undefined;
  }

  private stopHint(): string {
    if (this.shell.state !== "running") return "";
    return this.stopArmed ? this.theme.fg("error", "x again to STOP") : "x stop";
  }

  render(width: number): string[] {
    if (width < 8) return [];
    const inner = width - 4;
    const notice = this.actionNotice ?? this.readNotice;
    const { commandLines, paneRows } = this.layout(inner, notice);
    this.viewportRows = paneRows[this.stream];

    const lines = [this.theme.fg("border", `╭${"─".repeat(width - 2)}╮`)];
    const name = sanitizeShellText(this.shell.name ?? this.shell.shellId);
    const pid = this.shell.pid === undefined ? "pid —" : `pid ${this.shell.pid}`;
    const exit = this.shell.exitCode === undefined ? "" : ` · exit ${this.shell.exitCode}`;
    lines.push(
      this.row(`${this.shell.state} · ${name} · ${pid}${exit} · ${duration(this.shell)}`, inner),
    );
    for (const line of commandLines) lines.push(this.row(this.theme.fg("dim", line), inner));
    this.renderPane(lines, "stdout", paneRows.stdout, inner);
    lines.push(this.row(this.theme.fg("dim", "─".repeat(inner)), inner));
    this.renderPane(lines, "stderr", paneRows.stderr, inner);
    const status = this.statusNotice(notice);
    if (status !== undefined) lines.push(this.row(status, inner));
    lines.push(this.row(this.theme.fg("dim", "─".repeat(inner)), inner));
    lines.push(
      this.row(
        [this.stopHint(), "Tab switch pane", "↑↓/kj · PgUp/PgDn · End follow · Esc/q back"]
          .filter(Boolean)
          .join(" · "),
        inner,
      ),
    );
    lines.push(this.theme.fg("border", `╰${"─".repeat(width - 2)}╯`));
    return lines;
  }

  invalidate(): void {}

  dispose(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private poll(): void {
    if (this.closed || this.evicted || this.polling) return;
    const previousStdoutCursor = this.streams.stdout.cursor;
    const previousStderrCursor = this.streams.stderr.cursor;
    this.polling = true;
    try {
      const result = this.manager.read({
        requesterId: this.requesterId,
        isAdmin: true,
        shellId: this.shell.shellId,
        stdoutOffset: this.streams.stdout.cursor,
        stderrOffset: this.streams.stderr.cursor,
        maxBytes: READ_BYTES,
      });
      this.shell = result.shell;
      this.append("stdout", result.stdout);
      this.append("stderr", result.stderr);
      this.readNotice = undefined;
      this.tui.requestRender();
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      if (/not found|unknown shell|missing/i.test(message)) {
        this.evicted = true;
      } else {
        this.readNotice = `Read failed: ${message}`;
      }
      this.tui.requestRender();
    } finally {
      this.polling = false;
    }
    const hasUnread = [this.streams.stdout, this.streams.stderr].some(
      (state) => state.cursor !== undefined && state.cursor < state.endOffset,
    );
    const madeProgress =
      this.streams.stdout.cursor !== previousStdoutCursor ||
      this.streams.stderr.cursor !== previousStderrCursor;
    if (!this.closed && !this.evicted && (hasUnread || this.shell.state === "running")) {
      this.timer = detachedTimeout(
        () => {
          this.timer = undefined;
          this.poll();
        },
        hasUnread && madeProgress ? DRAIN_POLL_MS : POLL_MS,
      );
    }
  }

  private append(stream: StreamName, chunk: ShellStreamChunk): void {
    const state = this.streams[stream];
    if (chunk.dropped) state.dropped = true;
    state.cursor = chunk.nextOffset;
    state.endOffset = chunk.endOffset;
    if (chunk.data.length === 0) return;

    state.hasOutput = true;
    const text = state.partial + chunk.data;
    state.retainedChars -= state.partial.length;
    state.partial = "";

    let start = 0;
    for (;;) {
      const newline = text.indexOf("\n", start);
      if (newline < 0) break;
      this.retainLine(state, sanitizeShellText(text.slice(start, newline)));
      start = newline + 1;
    }
    state.partial = text.slice(start);
    if (state.partial.length > SHELL_VIEWER_MAX_CHARS) {
      state.partial = state.partial.slice(-SHELL_VIEWER_MAX_CHARS);
      state.truncated = true;
    }
    state.retainedChars += state.partial.length;
    this.trimRetained(state);
  }

  private contentLines(state: StreamState): string[] {
    const lines = state.hasOutput
      ? [...state.lines, sanitizeShellText(state.partial)]
      : [this.theme.fg("dim", "(no output)")];
    if (state.truncated)
      lines.unshift(this.theme.fg("warning", "[earlier output omitted from viewer]"));
    if (state.dropped)
      lines.unshift(this.theme.fg("warning", "[earlier output dropped from buffer]"));
    return lines;
  }

  private renderPane(lines: string[], stream: StreamName, rows: number, inner: number): void {
    const state = this.streams[stream];
    const content = this.contentLines(state);
    const maxScroll = Math.max(0, content.length - rows);
    if (state.follow) state.scroll = maxScroll;
    state.scroll = Math.min(state.scroll, maxScroll);
    const label =
      stream === this.stream ? this.theme.fg("accent", stream) : this.theme.fg("dim", stream);
    lines.push(this.row(label, inner));
    for (let index = 0; index < rows; index++) {
      lines.push(this.row(content[state.scroll + index] ?? "", inner));
    }
  }

  private retainLine(state: StreamState, line: string): void {
    const retained =
      line.length > SHELL_VIEWER_MAX_CHARS ? line.slice(-SHELL_VIEWER_MAX_CHARS) : line;
    if (retained.length !== line.length) state.truncated = true;
    state.lines.push(retained);
    state.retainedChars += retained.length;
  }

  private trimRetained(state: StreamState): void {
    let remove = 0;
    while (
      remove < state.lines.length &&
      (state.lines.length - remove > SHELL_VIEWER_MAX_LINES ||
        state.retainedChars > SHELL_VIEWER_MAX_CHARS)
    ) {
      state.retainedChars -= state.lines[remove]?.length ?? 0;
      remove += 1;
    }
    if (remove === 0) return;
    state.lines.splice(0, remove);
    state.scroll = Math.max(0, state.scroll - remove);
    state.truncated = true;
  }

  private key(
    id: "tui.select.up" | "tui.select.down" | "tui.select.pageUp" | "tui.select.pageDown",
    fallback: "up" | "down" | "pageUp" | "pageDown",
    data: string,
  ): boolean {
    return this.keybindings ? this.keybindings.matches(data, id) : matchesKey(data, fallback);
  }

  private close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.done(undefined);
  }

  private commandLines(inner: number, maxRows: number): string[] {
    const width = Math.max(1, inner - 2);
    const wrapped = wrapTextWithAnsi(sanitizeShellText(this.shell.command), width);
    const kept = wrapped.slice(0, maxRows);
    if (wrapped.length > maxRows) {
      const last = kept.length - 1;
      kept[last] = truncateToWidth(`${kept[last] ?? ""}…`, width, "…", false);
    }
    return kept.map((line, index) => `${index === 0 ? "$" : " "} ${line}`);
  }

  private row(content: string, inner: number): string {
    const clipped = truncateToWidth(content, inner, "…", true);
    return `${this.theme.fg("border", "│")} ${clipped}${" ".repeat(Math.max(0, inner - visibleWidth(clipped)))} ${this.theme.fg("border", "│")}`;
  }
}
