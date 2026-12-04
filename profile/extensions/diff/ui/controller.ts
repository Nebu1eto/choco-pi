import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { sanitizeTerminalText } from "../../lib/changes/terminal-text.ts";
import type { DiffPaneDefault } from "../../lib/agent-preferences.ts";
import { editorRendersMarkdown, markdownText } from "../../lib/changes/markdown.ts";
import { DIFF_SUBCOMMANDS, parseDiffCommand, type DiffCommand } from "./command.ts";
import {
  type DiffPaneController,
  type DiffPaneDependencies,
  type DiffPaneProbe,
  noBaseMarkdown,
  errorText,
  TOGGLE_SHORTCUT,
  FOCUS_SHORTCUT,
  ENTER_PANE_SHORTCUT,
  SUBAGENT_DONE_EVENTS,
  READ_ONLY_TOOLS,
} from "./pane-state.ts";
import {
  prefs,
  sessionFor,
  readDefaultStatusSafe,
  readWrapModeSafe,
  sessionHasBaseline,
  say,
  reportFailure,
  shutdown,
} from "./pane-session.ts";
import { manualRefresh } from "./recorded-sync.ts";
import {
  applySource,
  resetToSessionSource,
  branchSource,
  showSource,
  sourceBranch,
  sourceTurn,
} from "./checkpoint-nav.ts";
import { sendNotes, clearNotes, startReview } from "./pane-actions.ts";
import {
  setWidth,
  setWrapMode,
  wrapModeStatus,
  openPane,
  showInline,
  userOpen,
  userClose,
  toggle,
  focusToggle,
} from "./host-binding.ts";
import { requestRefresh, autoOpenInBackground } from "./refresh-lifecycle.ts";

export {
  DOUBLE_ESCAPE_MS,
  ENTER_PANE_SHORTCUT,
  FOCUS_SHORTCUT,
  READ_ONLY_TOOLS,
  SUBAGENT_DONE_EVENTS,
  TOGGLE_SHORTCUT,
  type DiffPaneDependencies,
  type DiffPaneProbe,
} from "./pane-state.ts";

type DiffSession = ReturnType<typeof sessionFor>;

type CommandContext = Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1];

type SavedPrefs = Awaited<ReturnType<ReturnType<typeof prefs>["load"]>>;

function applyLoadedPreferences(
  session: DiffSession,
  saved: SavedPrefs,
  defaultStatus: DiffPaneDefault,
  wrapMode: DiffSession["wrapMode"],
): void {
  if (!session.defaultStatusChosen) session.defaultStatus = defaultStatus;
  if (!session.wrapModeChosen) {
    const changed = session.wrapMode !== wrapMode;
    session.wrapMode = wrapMode;
    if (changed && session.view) {
      session.view.invalidate();
      session.view.revealSelection();
      session.host?.requestRender();
    }
  }
  if (!session.userActed) session.width = saved.width;
}

async function loadSessionPreferences(
  pane: DiffPaneController,
  session: DiffSession,
): Promise<void> {
  const load = Promise.all([
    prefs(pane).load(),
    readDefaultStatusSafe(pane),
    readWrapModeSafe(pane),
  ]).then(([saved, defaultStatus, wrapMode]) => {
    if (!session.alive || pane.current !== session) return;
    applyLoadedPreferences(session, saved, defaultStatus, wrapMode);
  });
  session.prefsPending = load;
  try {
    await load;
  } finally {
    if (session.prefsPending === load) session.prefsPending = undefined;
  }
}

async function startDiffSession(
  pane: DiffPaneController,
  ctx: Parameters<typeof sessionFor>[1],
): Promise<void> {
  const previous = pane.current;
  if (previous?.alive) shutdown(pane, previous);
  const session = sessionFor(pane, ctx);
  if (ctx.mode !== "tui") return;
  await loadSessionPreferences(pane, session);
  if (!session.alive || pane.current !== session) return;
  if (session.userActed || session.host) return;
  if (session.defaultStatus === "on") {
    openPane(pane, session, { announce: false, overlay: true });
  } else if (session.defaultStatus === "auto" && sessionHasBaseline(pane, session)) {
    autoOpenInBackground(pane);
  }
}

const HEADLESS_TUI_ONLY_NOTICES = new Map<DiffCommand["kind"], string>([
  ["notes", "Notes and turn sources need the diff pane in the terminal UI."],
  ["source-turn", "Notes and turn sources need the diff pane in the terminal UI."],
  ["auto", "The diff pane opens by itself only in the terminal UI."],
  ["wrap", "Line wrap applies to the diff pane in the terminal UI."],
]);

async function showHeadlessBranch(
  pane: DiffPaneController,
  session: DiffSession,
  ctx: CommandContext,
  base: string | undefined,
): Promise<void> {
  const choice = await branchSource(pane, session, base);
  if (choice.kind === "none") {
    const editor = editorRendersMarkdown(pane.env);
    ctx.ui.notify(
      editor ? noBaseMarkdown(choice) : sanitizeTerminalText(choice.message),
      "warning",
    );
  }
  if (choice.kind !== "found") return;
  applySource(pane, session, choice.source);
  await showInline(pane, session, undefined);
}

async function runHeadlessDiffCommand(
  pane: DiffPaneController,
  session: DiffSession,
  ctx: CommandContext,
  command: DiffCommand,
): Promise<void> {
  if (command.kind === "invalid") {
    const editor = editorRendersMarkdown(pane.env);
    ctx.ui.notify(editor ? markdownText(command.message) : command.message, "warning");
    return;
  }
  if (command.kind === "review") {
    startReview(pane, session);
    return;
  }
  const notice = HEADLESS_TUI_ONLY_NOTICES.get(command.kind);
  if (notice) {
    ctx.ui.notify(notice, "info");
    return;
  }
  if (command.kind === "source-branch") {
    await showHeadlessBranch(pane, session, ctx, command.base);
    return;
  }
  if (command.kind === "source") applySource(pane, session, command.source);
  else resetToSessionSource(pane, session);
  await showInline(pane, session, undefined);
}

function autoOpenStatus(defaultStatus: DiffPaneDefault): string {
  if (defaultStatus === "on")
    return "The diff pane opens on startup (/diff auto off stops it, or change it in /preferences).";
  if (defaultStatus === "auto")
    return "The diff pane opens by itself when the session has changes (/diff auto off stops it).";
  return "The diff pane does not open by itself (/diff auto on turns it back on).";
}

async function saveAutoOpen(
  pane: DiffPaneController,
  session: DiffSession,
  enabled: boolean,
): Promise<boolean> {
  const next: DiffPaneDefault = enabled ? "auto" : "off";
  session.defaultStatus = next;
  session.defaultStatusChosen = true;
  if (next === "auto") session.autoArmed = true;
  if (!pane.deps.writeDefaultStatus) return true;
  try {
    await pane.deps.writeDefaultStatus(next);
  } catch (error) {
    reportFailure(
      pane,
      session,
      `Could not save the diff panel default: ${errorText(error)}`,
      error,
    );
    return false;
  }
  return session.alive;
}

async function setAutoOpen(
  pane: DiffPaneController,
  session: DiffSession,
  enabled: boolean | undefined,
): Promise<void> {
  if (enabled !== undefined && !(await saveAutoOpen(pane, session, enabled))) return;
  say(pane, session, autoOpenStatus(session.defaultStatus));
}

type PaneCommandKind = "toggle" | "open" | "close" | "focus" | "refresh" | "width" | "wrap";

type PaneCommand = Extract<DiffCommand, { kind: PaneCommandKind }>;

const PANE_COMMAND_KINDS: ReadonlySet<DiffCommand["kind"]> = new Set<PaneCommandKind>([
  "toggle",
  "open",
  "close",
  "focus",
  "refresh",
  "width",
  "wrap",
]);

function isPaneCommand(command: DiffCommand): command is PaneCommand {
  return PANE_COMMAND_KINDS.has(command.kind);
}

async function runPaneCommand(
  pane: DiffPaneController,
  session: DiffSession,
  ctx: CommandContext,
  command: PaneCommand,
): Promise<void> {
  switch (command.kind) {
    case "toggle":
      await toggle(pane, session);
      return;
    case "open":
      await userOpen(pane, session);
      return;
    case "close":
      userClose(pane, session);
      return;
    case "focus":
      if (!session.host?.isFocused()) await focusToggle(pane, session);
      return;
    case "width":
      setWidth(pane, session, command.width);
      if (!session.host) ctx.ui.notify(`Diff pane width set to ${session.width}.`, "info");
      return;
    case "wrap":
      if (command.mode !== undefined) await setWrapMode(pane, session, command.mode);
      else say(pane, session, wrapModeStatus(session.wrapMode));
      return;
    case "refresh":
      if (session.host) manualRefresh(pane, session);
      else await showInline(pane, session, undefined);
      return;
  }
}

async function runSourceCommand(
  pane: DiffPaneController,
  session: DiffSession,
  command: Exclude<DiffCommand, PaneCommand>,
): Promise<void> {
  switch (command.kind) {
    case "invalid":
      say(pane, session, command.message, "warning");
      return;
    case "source":
      await showSource(pane, session, command.source);
      return;
    case "source-turn":
      await sourceTurn(pane, session, command.turn);
      return;
    case "source-branch":
      await sourceBranch(pane, session, command.base);
      return;
    case "auto":
      await setAutoOpen(pane, session, command.enabled);
      return;
    case "notes":
      if (command.action === "send") await sendNotes(pane, session);
      else await clearNotes(pane, session);
      return;
    case "review":
      startReview(pane, session);
      return;
  }
}

async function runDiffCommand(
  pane: DiffPaneController,
  args: string,
  ctx: CommandContext,
): Promise<void> {
  const session = sessionFor(pane, ctx);
  const command = parseDiffCommand(args);
  if (ctx.mode !== "tui") {
    await runHeadlessDiffCommand(pane, session, ctx, command);
    return;
  }
  if (isPaneCommand(command)) await runPaneCommand(pane, session, ctx, command);
  else await runSourceCommand(pane, session, command);
}

function diffArgumentCompletions(prefix: string) {
  const typed = prefix.trim();
  const items = DIFF_SUBCOMMANDS.filter(
    (item) => item.value.startsWith(typed) && item.value !== typed,
  ).map((item) => ({ value: item.value, label: item.value, description: item.description }));
  return items.length > 0 ? items : null;
}

function registerRefreshTriggers(pi: ExtensionAPI, pane: DiffPaneController): void {
  pi.on("tool_execution_end", (event) => {
    requestRefresh(pane, "tool");
    if (!READ_ONLY_TOOLS.has(event.toolName)) autoOpenInBackground(pane);
  });
  pi.on("agent_settled", () => {
    requestRefresh(pane, "settled");
  });
  pi.on("turn_start", () => {
    requestRefresh(pane, "turn");
  });
  for (const channel of SUBAGENT_DONE_EVENTS) {
    pi.events.on(channel, () => {
      requestRefresh(pane, "subagent");
      autoOpenInBackground(pane);
    });
  }
}

function registerPaneShortcuts(pi: ExtensionAPI, pane: DiffPaneController): void {
  pi.registerShortcut(TOGGLE_SHORTCUT, {
    description: "Toggle the diff pane",
    handler: async (ctx) => {
      if (ctx.mode === "tui") await toggle(pane, sessionFor(pane, ctx));
    },
  });
  pi.registerShortcut(FOCUS_SHORTCUT, {
    description: "Move focus into or out of the diff pane",
    handler: async (ctx) => {
      if (ctx.mode === "tui") await focusToggle(pane, sessionFor(pane, ctx));
    },
  });
  pi.registerShortcut(ENTER_PANE_SHORTCUT, {
    description: "Move focus into the open diff pane",
    handler: (ctx) =>
      new Promise<void>((resolve) => {
        if (ctx.mode === "tui") {
          const host = sessionFor(pane, ctx).host;
          if (host && !host.isFocused()) host.focus();
        }
        resolve();
      }),
  });
}

export function registerDiffPane(pi: ExtensionAPI, deps: DiffPaneDependencies): DiffPaneProbe {
  const pane: DiffPaneController = {
    pi,
    deps,
    env: deps.env ?? process.env,
    current: undefined,
    prefsStore: undefined,
  };

  pi.on("session_start", (_event, ctx) => startDiffSession(pane, ctx));
  pi.on("session_shutdown", () => {
    if (pane.current) shutdown(pane, pane.current);
    if (pane.prefsStore) void pane.prefsStore.flush();
  });
  registerRefreshTriggers(pi, pane);
  pi.registerCommand("diff", {
    description: "Show this session's changes in a side pane",
    getArgumentCompletions: diffArgumentCompletions,
    handler: (args, ctx) => runDiffCommand(pane, args, ctx),
  });
  registerPaneShortcuts(pi, pane);

  return { session: () => pane.current };
}
