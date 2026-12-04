import type {
  BackgroundWorkItem,
  BackgroundWorkParticipant,
} from "@choco-pi/shared/background-work";
import type { ShellManager, ShellResult } from "./shell-manager.ts";

export const SHELLS_BACKGROUND_WORK_PARTICIPANT = "shells";
const LABEL_CHARACTERS = 80;

export type BackgroundWorkManager = Pick<
  ShellManager,
  "list" | "pendingCompletions" | "isCompletionAcknowledged"
>;

export function shortShellLabel(shell: Pick<ShellResult, "name" | "command">): string {
  const source = shell.name ?? shell.command;
  const firstLine = source.trim().split(/\r?\n/, 1)[0] ?? "";
  const characters = Array.from(firstLine);
  const multiline = /\r?\n/.test(source.trim());
  if (characters.length <= LABEL_CHARACTERS && !multiline) return firstLine;
  return `${characters.slice(0, LABEL_CHARACTERS - 1).join("")}…`;
}

export function outstandingShellWork(
  manager: BackgroundWorkManager | undefined,
  rootSessionId: string,
): BackgroundWorkItem[] {
  if (manager === undefined || rootSessionId.length === 0) return [];
  const items: BackgroundWorkItem[] = [];
  for (const shell of manager.list({ requesterId: rootSessionId, isAdmin: false }).shells) {
    if (shell.state !== "running") continue;
    items.push({
      kind: "shell",
      id: shell.shellId,
      label: shortShellLabel(shell),
      startedAt: shell.startedAt,
    });
  }
  for (const shell of manager.pendingCompletions(rootSessionId)) {
    if (manager.isCompletionAcknowledged(shell)) continue;
    items.push({
      kind: "notification",
      id: `shell-completion:${shell.shellId}`,
      label: `shell completion: ${shortShellLabel(shell)}`,
      startedAt: shell.endedAt ?? shell.startedAt,
    });
  }
  return items;
}

export function createShellsBackgroundWorkParticipant(
  readManager: () => BackgroundWorkManager | undefined,
): BackgroundWorkParticipant {
  return {
    name: SHELLS_BACKGROUND_WORK_PARTICIPANT,
    outstanding: (rootSessionId) => outstandingShellWork(readManager(), rootSessionId),
  };
}
