import {
  type Component,
  matchesKey,
  type TUI,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

import { sanitizeShellText, ShellOutputViewer, type ShellTheme } from "./shell-viewer.ts";

export const SHELLS_OVERLAY_HEIGHT_PCT = 70;

const ROW_PREFIX_WIDTH = 4;

export type ShellState = "running" | "exited" | "stopped" | "failed";

export interface ShellSummary {
  shellId: string;
  ownerId: string;
  name?: string;
  command: string;
  cwd: string;
  state: ShellState;
  pid?: number;
  exitCode?: number;
  signal?: string;
  error?: string;
  startedAt: number;
  endedAt?: number;
}

export interface ShellsManager {
  list(input: { requesterId: string; isAdmin: boolean }): { shells: ShellSummary[] };
  read(input: {
    requesterId: string;
    isAdmin: boolean;
    shellId: string;
    stdoutOffset?: number;
    stderrOffset?: number;
    maxBytes?: number;
  }): {
    shell: ShellSummary;
    stdout: ShellStreamChunk;
    stderr: ShellStreamChunk;
  };
  stop(input: { requesterId: string; isAdmin: boolean; shellId: string }): Promise<ShellSummary>;
  onChange?(listener: () => void): () => void;
}

export interface ShellStreamChunk {
  data: string;
  startOffset: number;
  nextOffset: number;
  endOffset: number;
  dropped: boolean;
}

export interface ShellViewerKeybindings {
  matches(
    data: string,
    keybinding: "tui.select.up" | "tui.select.down" | "tui.select.pageUp" | "tui.select.pageDown",
  ): boolean;
}

export interface ShellsUICtx {
  custom<T>(
    factory: (
      tui: TUI,
      theme: ShellTheme,
      keybindings: ShellViewerKeybindings | undefined,
      done: (result: T) => void,
    ) => Component,
    options?: ShellCustomOptions,
  ): Promise<T>;
}

export interface ShellCustomOptions {
  overlay?: boolean;
  overlayOptions?: {
    anchor?: "center";
    width?: number | `${number}%`;
    maxHeight?: number | `${number}%`;
  };
}

function viewerKey(
  data: string,
  keybindings: ShellViewerKeybindings | undefined,
  id: "tui.select.up" | "tui.select.down" | "tui.select.pageUp" | "tui.select.pageDown",
  fallback: "up" | "down" | "pageUp" | "pageDown",
): boolean {
  return keybindings ? keybindings.matches(data, id) : matchesKey(data, fallback);
}

function elapsed(shell: ShellSummary): string {
  const end = shell.endedAt ?? Date.now();
  const seconds = Math.max(0, Math.floor((end - shell.startedAt) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
}

function stateMark(shell: ShellSummary, theme: ShellTheme): string {
  if (shell.state === "running") return theme.fg("accent", "●");
  if (shell.state === "exited") return theme.fg("success", "✓");
  if (shell.state === "failed") return theme.fg("error", "✗");
  return theme.fg("muted", "○");
}

function firstVisibleEntry(entries: string[][], selectedIndex: number, maxRows: number): number {
  let start = selectedIndex;
  let used = entries[start]?.length ?? 0;
  while (start > 0) {
    const height = entries[start - 1]?.length ?? 0;
    if (used + height > maxRows) break;
    used += height;
    start -= 1;
  }
  return start;
}

function visibleEntryCount(entries: string[][], start: number, maxRows: number): number {
  let height = 0;
  let count = 0;
  for (const entry of entries.slice(start)) {
    if (height + entry.length > maxRows) break;
    height += entry.length;
    count += 1;
  }
  return count;
}

export class ShellsOverlay implements Component {
  private selectedIndex = 0;
  private stopArmed = false;
  private closed = false;
  private listError: string | undefined;
  private actionError: string | undefined;
  private unsubscribe: (() => void) | undefined;
  private lastHeight = 8;

  private readonly tui: TUI;
  private readonly manager: ShellsManager;
  private readonly requesterId: string;
  private readonly theme: ShellTheme;
  private readonly done: (result: ShellSummary | undefined) => void;
  private readonly keybindings: ShellViewerKeybindings | undefined;

  constructor(
    tui: TUI,
    manager: ShellsManager,
    requesterId: string,
    theme: ShellTheme,
    done: (result: ShellSummary | undefined) => void,
    keybindings?: ShellViewerKeybindings,
  ) {
    this.tui = tui;
    this.manager = manager;
    this.requesterId = requesterId;
    this.theme = theme;
    this.done = done;
    this.keybindings = keybindings;
    this.unsubscribe = manager.onChange?.(() => {
      if (!this.closed) this.tui.requestRender();
    });
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape") || matchesKey(data, "q")) {
      this.close(undefined);
      return;
    }

    const shells = this.shells();
    if (shells.length === 0) return;
    if (matchesKey(data, "enter")) {
      this.close(shells[this.selectedIndex]);
      return;
    }
    if (matchesKey(data, "x")) {
      this.handleStopKey(shells[this.selectedIndex]);
      return;
    }
    const next = this.selectionTarget(data, shells.length);
    if (next === undefined) {
      this.disarmStop();
      return;
    }
    this.stopArmed = false;
    if (next !== this.selectedIndex) {
      this.selectedIndex = next;
      this.tui.requestRender();
    }
  }

  private handleStopKey(selected: ShellSummary | undefined): void {
    if (selected?.state !== "running") return;
    if (!this.stopArmed) {
      this.stopArmed = true;
      this.tui.requestRender();
      return;
    }
    this.stopArmed = false;
    void this.manager
      .stop({ requesterId: this.requesterId, isAdmin: true, shellId: selected.shellId })
      .then(() => {
        this.actionError = undefined;
      })
      .catch((cause: unknown) => {
        this.actionError = `Stop failed: ${cause instanceof Error ? cause.message : String(cause)}`;
      })
      .finally(() => {
        this.tui.requestRender();
      });
  }

  private disarmStop(): void {
    if (!this.stopArmed) return;
    this.stopArmed = false;
    this.tui.requestRender();
  }

  private selectionTarget(data: string, count: number): number | undefined {
    const current = this.selectedIndex;
    const last = count - 1;
    const page = Math.max(1, this.lastHeight);
    const bindings = this.keybindings;
    if (viewerKey(data, bindings, "tui.select.up", "up") || matchesKey(data, "k")) {
      return Math.max(0, current - 1);
    }
    if (viewerKey(data, bindings, "tui.select.down", "down") || matchesKey(data, "j")) {
      return Math.min(last, current + 1);
    }
    if (viewerKey(data, bindings, "tui.select.pageUp", "pageUp") || matchesKey(data, "shift+up")) {
      return Math.max(0, current - page);
    }
    if (
      viewerKey(data, bindings, "tui.select.pageDown", "pageDown") ||
      matchesKey(data, "shift+down")
    ) {
      return Math.min(last, current + page);
    }
    if (matchesKey(data, "home")) return 0;
    if (matchesKey(data, "end")) return last;
    return undefined;
  }

  private pushEntry(
    lines: string[],
    shell: ShellSummary,
    entry: string[],
    selected: boolean,
    inner: number,
  ): void {
    const bullet = selected ? this.theme.fg("accent", "●") : " ";
    for (let line = 0; line < entry.length; line++) {
      const prefix =
        line === 0 ? `${bullet} ${stateMark(shell, this.theme)} ` : " ".repeat(ROW_PREFIX_WIDTH);
      lines.push(this.row(`${prefix}${entry[line] ?? ""}`, inner));
    }
  }

  private footerHint(selected: ShellSummary | undefined): string {
    const errorText = this.actionError ?? this.listError;
    const error = errorText ? this.theme.fg("error", errorText) : "";
    return [error || this.stopHint(selected), "↑↓/kj move · PgUp/PgDn · Enter view · Esc/q close"]
      .filter(Boolean)
      .join(" · ");
  }

  private stopHint(selected: ShellSummary | undefined): string {
    if (selected?.state !== "running") return "";
    return this.stopArmed ? this.theme.fg("error", "x again to STOP") : "x stop";
  }

  render(width: number): string[] {
    if (width < 8) return [];
    const shells = this.shells();
    this.selectedIndex = Math.min(this.selectedIndex, Math.max(0, shells.length - 1));
    const inner = width - 4;
    const maxRows = Math.max(
      3,
      Math.floor((this.tui.terminal.rows * SHELLS_OVERLAY_HEIGHT_PCT) / 100) - 6,
    );
    const bodyWidth = Math.max(1, inner - ROW_PREFIX_WIDTH);
    const entries = shells.map((shell) => this.entryLines(shell, bodyWidth, maxRows));
    const start = firstVisibleEntry(entries, this.selectedIndex, maxRows);
    const visibleCount = visibleEntryCount(entries, start, maxRows);
    this.lastHeight = Math.max(1, visibleCount);
    const lines = [this.theme.fg("border", `╭${"─".repeat(width - 2)}╮`)];
    lines.push(this.row(`Shells (${shells.length})`, inner));
    lines.push(this.row(this.theme.fg("dim", "─".repeat(inner)), inner));
    if (visibleCount === 0) lines.push(this.row(this.theme.fg("dim", "(no shells)"), inner));
    for (let position = start; position < start + visibleCount; position++) {
      const shell = shells[position];
      if (!shell) continue;
      const entry = entries[position] ?? [];
      this.pushEntry(lines, shell, entry, position === this.selectedIndex, inner);
    }
    lines.push(this.row(this.theme.fg("dim", "─".repeat(inner)), inner));
    lines.push(this.row(this.footerHint(shells[this.selectedIndex]), inner));
    lines.push(this.theme.fg("border", `╰${"─".repeat(width - 2)}╯`));
    return lines;
  }

  invalidate(): void {}

  dispose(): void {
    this.closed = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  private shells(): ShellSummary[] {
    try {
      const shells = this.manager.list({ requesterId: this.requesterId, isAdmin: true }).shells;
      this.listError = undefined;
      return shells;
    } catch (error: unknown) {
      this.listError = error instanceof Error ? error.message : String(error);
      return [];
    }
  }

  private close(result: ShellSummary | undefined): void {
    if (this.closed) return;
    this.closed = true;
    this.done(result);
  }

  private entryLines(shell: ShellSummary, width: number, maxRows: number): string[] {
    const label = sanitizeShellText(shell.name ?? shell.command).trim();
    const pid = shell.pid === undefined ? "" : ` pid ${shell.pid}`;
    const meta = this.theme.fg("dim", `· ${shell.state}${pid} · ${elapsed(shell)}`);
    const wrapped = wrapTextWithAnsi(`${label} ${meta}`, width);
    if (wrapped.length <= maxRows) return wrapped;
    const kept = wrapped.slice(0, maxRows);
    const last = kept.length - 1;
    kept[last] = truncateToWidth(`${kept[last] ?? ""}…`, width, "…", false);
    return kept;
  }

  private row(content: string, inner: number): string {
    const clipped = truncateToWidth(content, inner, "…", true);
    return `${this.theme.fg("border", "│")} ${clipped}${" ".repeat(Math.max(0, inner - visibleWidth(clipped)))} ${this.theme.fg("border", "│")}`;
  }
}

export async function openShellsOverlay(
  ui: ShellsUICtx,
  manager: ShellsManager,
  requesterId: string,
): Promise<void> {
  for (;;) {
    const selected = await ui.custom<ShellSummary | undefined>(
      (tui, theme, keybindings, done) =>
        new ShellsOverlay(tui, manager, requesterId, theme, done, keybindings),
      {
        overlay: true,
        overlayOptions: {
          anchor: "center",
          width: "90%",
          maxHeight: `${SHELLS_OVERLAY_HEIGHT_PCT}%`,
        },
      },
    );
    if (!selected) return;
    await ui.custom<undefined>(
      (tui, theme, keybindings, done) =>
        new ShellOutputViewer(tui, manager, requesterId, selected, theme, done, keybindings),
      {
        overlay: true,
        overlayOptions: {
          anchor: "center",
          width: "90%",
          maxHeight: `${SHELLS_OVERLAY_HEIGHT_PCT}%`,
        },
      },
    );
  }
}
