import type { Theme } from "@earendil-works/pi-coding-agent";
import type { ReadShellResult, ShellManager, ShellResult } from "./shell-manager.ts";
import { formatElapsed } from "./shell-reminder.ts";
import { viewReminder } from "./tool-view.ts";

export const SHELL_NOTIFICATION_TYPE = "shell-completion-notification";
const COMPLETION_TAIL_CHARACTERS = 480;
const COMPLETION_TAIL_BYTES = 2_048;
const REMINDER_TAIL_BYTES = 2_048;
const REMINDER_TAIL_CHARACTERS = 2_048;
const REMINDER_TAIL_LINES = 20;
const REMINDER_COMMAND_CHARACTERS = 500;
const REMINDER_RENDER_TAIL_CHARACTERS = 160;

export interface ShellCompletionDetails {
  shells: Array<{
    shellId: string;
    name?: string;
    state: ShellResult["state"];
    exitCode?: number;
    signal?: NodeJS.Signals;
    error?: string;
    stdout: CompletionStreamDetails;
    stderr: CompletionStreamDetails;
  }>;
}

interface CompletionStreamDetails {
  tail: string;
  startOffset: number;
  nextOffset: number;
  endOffset: number;
  dropped: boolean;
}

export interface ShellReminderDetails {
  shellId: string;
  name?: string;
  command: string;
  startedAt: number;
  elapsedMs: number;
  stdout: CompletionStreamDetails;
  stderr: CompletionStreamDetails;
}

interface StatusPresentation {
  icon: string;
  color: "success" | "error" | "dim";
  label: string;
}

export interface ShellNotificationTheme {
  fg: Theme["fg"];
  bold: Theme["bold"];
  getBgAnsi?: Theme["getBgAnsi"];
}

function lastCharacters(value: string, maximum: number): string {
  if (maximum <= 0) return "";
  const characters = Array.from(value);
  return characters.length <= maximum ? value : characters.slice(-maximum).join("");
}

function firstCharacters(value: string, maximum: number): string {
  const characters = Array.from(value);
  return characters.length <= maximum ? value : `${characters.slice(0, maximum - 1).join("")}…`;
}

function lastLines(value: string, maximum: number): string {
  if (maximum <= 0 || value.length === 0) return "";
  const lines = value.split("\n");
  const keep = value.endsWith("\n") ? maximum + 1 : maximum;
  return lines.length <= keep ? value : lines.slice(-keep).join("\n");
}

function lineCount(value: string): number {
  if (value.length === 0) return 0;
  const lines = value.split("\n").length;
  return value.endsWith("\n") ? lines - 1 : lines;
}

function readOutputTail(
  manager: ShellManager,
  ownerId: string,
  shellId: string,
  tailBytes: number,
): ReadShellResult {
  const metadata = manager.read({ requesterId: ownerId, isAdmin: false, shellId, maxBytes: 1 });
  return manager.read({
    requesterId: ownerId,
    isAdmin: false,
    shellId,
    stdoutOffset: Math.max(metadata.stdout.startOffset, metadata.stdout.endOffset - tailBytes),
    stderrOffset: Math.max(metadata.stderr.startOffset, metadata.stderr.endOffset - tailBytes),
    maxBytes: tailBytes,
  });
}

export function boundGroupedTails(shells: ShellCompletionDetails["shells"]): void {
  let remaining = COMPLETION_TAIL_CHARACTERS;
  for (const shell of shells) {
    for (const stream of [shell.stdout, shell.stderr]) {
      stream.tail = lastCharacters(stream.tail, remaining);
      remaining -= Array.from(stream.tail).length;
    }
  }
}

function completionStream(
  stream: ReadShellResult["stdout"],
  tail: string,
): CompletionStreamDetails {
  return {
    tail,
    startOffset: stream.startOffset,
    nextOffset: stream.nextOffset,
    endOffset: stream.endOffset,
    dropped: stream.dropped,
  };
}

export function buildCompletionDetails(
  manager: ShellManager,
  shell: ShellResult,
): ShellCompletionDetails["shells"][number] {
  const output = readOutputTail(manager, shell.ownerId, shell.shellId, COMPLETION_TAIL_BYTES);
  const hasBoth = output.stdout.data.length > 0 && output.stderr.data.length > 0;
  const stdoutLimit = hasBoth ? COMPLETION_TAIL_CHARACTERS / 2 : COMPLETION_TAIL_CHARACTERS;
  const stdoutTail = lastCharacters(output.stdout.data, stdoutLimit);
  const remaining = COMPLETION_TAIL_CHARACTERS - Array.from(stdoutTail).length;
  const stderrTail = lastCharacters(output.stderr.data, remaining);
  return {
    shellId: shell.shellId,
    ...(shell.name !== undefined && { name: shell.name }),
    state: shell.state,
    ...(shell.exitCode !== undefined && { exitCode: shell.exitCode }),
    ...(shell.signal !== undefined && { signal: shell.signal }),
    ...(shell.error !== undefined && { error: shell.error }),
    stdout: completionStream(output.stdout, stdoutTail),
    stderr: completionStream(output.stderr, stderrTail),
  };
}

export function buildReminderDetails(
  manager: ShellManager,
  ownerId: string,
  shellId: string,
  now: number,
): ShellReminderDetails | undefined {
  const output = readOutputTail(manager, ownerId, shellId, REMINDER_TAIL_BYTES);
  const shell = output.shell;
  if (shell.state !== "running") return undefined;
  const hasBoth = output.stdout.data.length > 0 && output.stderr.data.length > 0;
  const stdoutTail = lastCharacters(
    lastLines(output.stdout.data, hasBoth ? REMINDER_TAIL_LINES / 2 : REMINDER_TAIL_LINES),
    hasBoth ? REMINDER_TAIL_CHARACTERS / 2 : REMINDER_TAIL_CHARACTERS,
  );
  const stderrTail = lastCharacters(
    lastLines(output.stderr.data, REMINDER_TAIL_LINES - lineCount(stdoutTail)),
    REMINDER_TAIL_CHARACTERS - Array.from(stdoutTail).length,
  );
  return {
    shellId: shell.shellId,
    ...(shell.name !== undefined && { name: shell.name }),
    command: firstCharacters(shell.command, REMINDER_COMMAND_CHARACTERS),
    startedAt: shell.startedAt,
    elapsedMs: Math.max(0, now - shell.startedAt),
    stdout: completionStream(output.stdout, stdoutTail),
    stderr: completionStream(output.stderr, stderrTail),
  };
}

export function shellReminderContent(details: ShellReminderDetails): string {
  const view = viewReminder(details);
  return `<shell-reminder>${JSON.stringify(view)}</shell-reminder>\nShell ${details.shellId} is still running after ${view.elapsed}. Check whether it is still making progress; use shell_read with the reported cursors (pass stdout.next_offset as stdout_offset and stderr.next_offset as stderr_offset) only if more output is needed. If it is hung or no longer needed, stop it with shell_stop. If it is an intentional long-lived service, leave it running.`;
}

export function renderShellReminder(
  details: ShellReminderDetails,
  theme: ShellNotificationTheme,
): string {
  const metadata = [details.name ?? details.shellId, `running ${formatElapsed(details.elapsedMs)}`];
  const tail = lastCharacters(
    [details.stdout.tail, details.stderr.tail]
      .filter(Boolean)
      .join(" | ")
      .replace(/\s+/g, " ")
      .trim(),
    REMINDER_RENDER_TAIL_CHARACTERS,
  );
  return [
    "",
    ` ${theme.fg("dim", "•")} ${theme.fg("accent", "◷")} ${theme.fg("toolTitle", theme.bold("Shell: Still running"))}`,
    `    ${theme.fg("dim", "└ ")}${theme.fg("accent", metadata.join(" · "))}`,
    ...(tail ? [theme.fg("toolOutput", `      ${tail}`)] : []),
    "",
  ].join("\n");
}

function statusPresentation(state: ShellResult["state"]): StatusPresentation {
  if (state === "exited") return { icon: "✓", color: "success", label: "Completed" };
  if (state === "stopped") return { icon: "■", color: "dim", label: "Stopped" };
  return { icon: "✗", color: "error", label: "Failed" };
}

export function renderShellCompletion(
  details: ShellCompletionDetails,
  theme: ShellNotificationTheme,
): string {
  return details.shells
    .map((shell) => {
      const status = statusPresentation(shell.state);
      const metadata = [
        shell.name ?? shell.shellId,
        shell.exitCode === undefined ? undefined : `exit ${shell.exitCode}`,
        shell.signal,
      ].filter(Boolean);
      const tail = [shell.stdout.tail, shell.stderr.tail]
        .filter(Boolean)
        .join(" | ")
        .replace(/\s+/g, " ");
      const background =
        theme.getBgAnsi?.(shell.state === "failed" ? "toolErrorBg" : "toolSuccessBg") ?? "";
      const outputColor = shell.state === "failed" ? "error" : "toolOutput";
      const lines = [
        "",
        ` ${theme.fg("dim", "•")} ${theme.fg(status.color, status.icon)} ${theme.fg("toolTitle", theme.bold(`Shell: ${status.label}`))}`,
        `    ${theme.fg("dim", "└ ")}${theme.fg("accent", metadata.join(" · "))}`,
        ...(tail ? [theme.fg(outputColor, `      ${tail}`)] : []),
        "",
      ];
      return lines.map((line) => background + line).join("\n");
    })
    .join("\n");
}
