import { type Terminal, type TUI, TuiMainScreen } from "@earendil-works/pi-tui";

function defaultTerminal(): Terminal {
  return {
    start: () => undefined,
    stop: () => undefined,
    drainInput: () => Promise.resolve(),
    write: () => undefined,
    columns: 100,
    rows: 40,
    kittyProtocolActive: false,
    moveBy: () => undefined,
    hideCursor: () => undefined,
    showCursor: () => undefined,
    clearLine: () => undefined,
    clearFromCursor: () => undefined,
    clearScreen: () => undefined,
    setTitle: () => undefined,
    setProgress: () => undefined,
    setProgramStatus: () => undefined,
  };
}

export function makeTerminal(overrides: Partial<Terminal> = {}): Terminal {
  return { ...defaultTerminal(), ...overrides };
}

export function quietTui(rows = 40): TUI {
  const tui = new TuiMainScreen(makeTerminal({ rows }));
  tui.requestRender = () => {};
  return tui;
}
