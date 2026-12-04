import type { Component, Terminal, TUI } from "@earendil-works/pi-tui";
import { defaultTerminal, makeTui } from "../../../../tests/helpers/host-fixtures.ts";

export function hostTui(
  children: readonly Component[],
  focused: Component | null = null,
  terminal: Terminal = defaultTerminal(),
): TUI {
  const tui = makeTui(terminal);
  for (const child of children) tui.addChild(child);
  tui.setFocus(focused);
  tui.requestRender = () => {};
  return tui;
}
