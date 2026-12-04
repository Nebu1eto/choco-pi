import type { ProgramStatus } from "@earendil-works/pi-tui";
import { compile, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { ProgramStatusHold, type ProgramStatusHoldOptions } from "./program-status-hold.ts";
import { callPredecessor, installMethodPatch } from "./ui/method-patch-registry.ts";

const PROBE_WIDGET_KEY = "choco-pi-subagents:terminal-probe";

const isProgramStatus = compile(
  obj(
    {
      state: oneOf(["idle", "working", "blocked", "done", "error", "clear"]),
      app: opt(str()),
      kind: opt(oneOf(["permission", "question", "auth"])),
      message: opt(str()),
    },
    { open: true },
  ),
).check;

export interface StatusTerminal {
  setProgramStatus(status: ProgramStatus): void;
}

export interface TerminalProbeUI {
  setWidget(
    key: string,
    content:
      | ((tui: { terminal: StatusTerminal }) => {
          render(width: number): string[];
          invalidate(): void;
        })
      | undefined,
    options?: { placement?: "aboveEditor" | "belowEditor" },
  ): void;
}

function captureTerminal(ui: TerminalProbeUI): StatusTerminal | undefined {
  let terminal: StatusTerminal | undefined;
  ui.setWidget(
    PROBE_WIDGET_KEY,
    (tui) => {
      terminal = tui.terminal;
      return { render: () => [], invalidate: () => {} };
    },
    { placement: "belowEditor" },
  );
  ui.setWidget(PROBE_WIDGET_KEY, undefined);
  return terminal;
}

export interface ProgramStatusBridge {
  hold: ProgramStatusHold;
  dispose(): void;
}

export function installProgramStatusBridge(
  ui: TerminalProbeUI,
  options: ProgramStatusHoldOptions,
): ProgramStatusBridge | undefined {
  const terminal = captureTerminal(ui);
  if (!terminal || !(terminal.setProgramStatus instanceof Function)) return undefined;
  const hold = new ProgramStatusHold(options);
  let restore: (() => void) | undefined;
  try {
    restore = installMethodPatch(
      terminal,
      "setProgramStatus",
      "background-program-status",
      ({ predecessor, receiver, args }) => {
        hold.attach((status: ProgramStatus) => {
          predecessor.call(receiver, status);
        });
        const status = args[0];
        if (isProgramStatus(status)) hold.report(status);
        else callPredecessor(predecessor, receiver, args);
      },
    );
  } catch {
    return undefined;
  }
  return {
    hold,
    dispose: () => {
      hold.dispose();
      restore?.();
      restore = undefined;
    },
  };
}
