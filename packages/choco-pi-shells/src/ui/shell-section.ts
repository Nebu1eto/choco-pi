import { isFunction, isRuntimeRecord, type RuntimeValue } from "@choco-pi/shared/runtime-values";
import { readGlobalSlot } from "@choco-pi/shared/symbols";
import type {
  ShellSectionProvider,
  ShellSectionRegistration,
  ShellSectionRow,
  ShellViewerHost,
} from "../../../choco-pi-subagents/src/ui/shell-section-contract.ts";
import type { ShellChangeEvent } from "../shell-manager.ts";
import type { ShellsManager, ShellSummary } from "./shells-overlay.ts";
import { sanitizeShellText, ShellOutputViewer } from "./shell-viewer.ts";

const SUBAGENT_MANAGER_KEY = Symbol.for("pi-subagents:manager");
const DEFAULT_LINGER_MS = 4_000;
const MAX_LABEL_LENGTH = 52;
const MAX_COMMAND_LENGTH = 52;
const MAX_OWNER_LENGTH = 32;
const MAX_DETAIL_LENGTH = 80;
const MAX_ERROR_LENGTH = 40;

export interface ShellSectionManager extends ShellsManager {
  onChange(listener: (event: ShellChangeEvent) => void): () => void;
}

interface ShellSectionHost {
  registerShellSection: (provider: ShellSectionProvider) => ShellSectionRegistration;
}

interface DisplayShell {
  shell: ShellSummary;
  settledAt?: number;
}

function lingeringRows(
  shells: Map<string, DisplayShell>,
  now: number,
  lingerMs: number,
  rootSessionId: string,
): ShellSectionRow[] {
  const rows: ShellSectionRow[] = [];
  for (const [shellId, display] of shells) {
    if (display.settledAt !== undefined && now - display.settledAt >= lingerMs) {
      shells.delete(shellId);
      continue;
    }
    rows.push(toSectionRow(display.shell, rootSessionId));
  }
  return rows;
}

async function openShellViewer(
  manager: ShellSectionManager,
  rootSessionId: string,
  shellId: string,
  ui: ShellViewerHost,
  onOpened: (close: () => void) => void,
): Promise<void> {
  const summary = manager
    .list({ requesterId: rootSessionId, isAdmin: true })
    .shells.find((shell) => shell.shellId === shellId);
  if (!summary) {
    const safeShellId = truncateText(sanitizeShellText(shellId).trim(), MAX_DETAIL_LENGTH);
    throw new Error(`Shell not found: ${safeShellId}`);
  }
  await ui.custom<undefined>(
    (tui, theme, keybindings, done) => {
      const viewer = new ShellOutputViewer(
        tui,
        manager,
        rootSessionId,
        summary,
        theme,
        done,
        keybindings,
      );
      onOpened(() => {
        done(undefined);
      });
      return viewer;
    },
    {
      overlay: true,
      overlayOptions: { anchor: "center", width: "90%", maxHeight: "70%" },
    },
  );
}

export function createShellSectionProvider(options: {
  manager: ShellSectionManager;
  rootSessionId: string;
  now?: () => number;
  lingerMs?: number;
}): ShellSectionProvider & { dispose(): void } {
  const { manager, rootSessionId } = options;
  const currentTime = options.now ?? Date.now;
  const lingerMs = options.lingerMs ?? DEFAULT_LINGER_MS;
  const shells = new Map<string, DisplayShell>();
  const listeners = new Set<() => void>();
  let disposed = false;

  for (const shell of manager.list({ requesterId: rootSessionId, isAdmin: true }).shells) {
    if (shell.state === "running") shells.set(shell.shellId, { shell });
  }

  const unsubscribe = manager.onChange((event) => {
    if (disposed) return;
    const previous = shells.get(event.shell.shellId);
    const settledAt =
      event.shell.state === "running" ? undefined : (previous?.settledAt ?? currentTime());
    shells.set(event.shell.shellId, { shell: event.shell, settledAt });
    for (const listener of listeners) listener();
  });

  return {
    rows(now) {
      return lingeringRows(shells, now, lingerMs, rootSessionId);
    },
    onChange(listener) {
      if (disposed) return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    stop(shellId) {
      return manager
        .stop({ requesterId: rootSessionId, isAdmin: true, shellId })
        .then(() => undefined);
    },
    openViewer(shellId, ui: ShellViewerHost, onOpened) {
      return openShellViewer(manager, rootSessionId, shellId, ui, onOpened);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribe();
      listeners.clear();
      shells.clear();
    },
  };
}

function isShellSectionRegistration(value: RuntimeValue): value is ShellSectionRegistration {
  return isRuntimeRecord(value) && value.unregister instanceof Function;
}

export function findShellSectionHost(): ShellSectionHost | undefined {
  const entry = readGlobalSlot(SUBAGENT_MANAGER_KEY);
  if (!isRuntimeRecord(entry)) return undefined;
  const register = entry.registerShellSection;
  if (!isFunction(register)) return undefined;
  return {
    registerShellSection(provider) {
      const registration = register.call(entry, provider);
      if (!isShellSectionRegistration(registration)) {
        throw new TypeError("The subagent shell section host returned an invalid registration.");
      }
      return registration;
    },
  };
}

function toSectionRow(shell: ShellSummary, rootSessionId: string): ShellSectionRow {
  const label = shell.name
    ? truncateText(sanitizeShellText(shell.name).trim(), MAX_LABEL_LENGTH)
    : truncateCommand(shell.command);
  const ownerId = truncateText(sanitizeShellText(shell.ownerId).trim(), MAX_OWNER_LENGTH);
  const error = shell.error
    ? truncateText(sanitizeShellText(shell.error), MAX_ERROR_LENGTH)
    : undefined;
  return {
    shellId: shell.shellId,
    label,
    ownerTag: shell.ownerId === rootSessionId ? "" : `[owner:${ownerId}]`,
    state: shell.state,
    pid: shell.pid,
    startedAt: shell.startedAt,
    endedAt: shell.endedAt,
    exitCode: shell.exitCode,
    error,
    command: truncateCommand(shell.command),
    cwd: truncateText(sanitizeShellText(shell.cwd).trim(), MAX_DETAIL_LENGTH),
  };
}

function truncateCommand(command: string): string {
  return truncateText(sanitizeShellText(command).replace(/\s+/g, " ").trim(), MAX_COMMAND_LENGTH);
}

function truncateText(text: string, length: number): string {
  if (text.length <= length) return text;
  return text.slice(0, length - 1) + "…";
}
