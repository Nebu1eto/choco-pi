import assert from "node:assert/strict";
import test from "node:test";
import {
  clearWidgetState,
  recordDiagnostics,
  recordFormatter,
  recordLsp,
  renderWidget,
  setSessionLanguages,
} from "../clients/widget-state.ts";

const theme = { fg: (color: string, text: string) => `<${color}>${text}</>` };

test("an empty widget renders nothing", () => {
  clearWidgetState();
  assert.deepEqual(renderWidget(100, theme), []);
});

test("a wide widget summarizes totals and lists blocking diagnostics", () => {
  clearWidgetState();
  setSessionLanguages(["ts"]);
  recordDiagnostics("/tmp/lsp-widget-a.ts", [
    { tool: "tsc", rule: "TS2304", message: "Cannot find name", line: 3, severity: "error" },
    { tool: "oxlint", message: "prefer const", line: 4, severity: "warning", semantic: "warning" },
  ]);
  recordLsp("tsserver", "/tmp", "spawn_start");
  const lines = renderWidget(100, theme);
  assert.equal(
    lines[0],
    " <accent>choco-pi-lsp</>  <dim>ts</>  <dim>LSP↑</>  <error>●1E</> <warning>!1W</>",
  );
  assert.equal(lines.length, 3);
  assert.match(lines[2] ?? "", /^ {3}<error>●<\/> .*L3.*<dim> TS2304<\/> {2}Cannot find name$/);
});

test("a narrow widget lists files vertically with formatter marks", () => {
  clearWidgetState();
  recordFormatter("/tmp/lsp-widget-b.ts", "oxfmt", true, true);
  recordFormatter("/tmp/lsp-widget-b.ts", "biome", false, false);
  recordLsp("pyright", "/tmp", "spawn_start");
  const initials = { fg: (color: string, text: string) => color.charAt(0) + text };
  assert.deepEqual(renderWidget(69, initials), [
    " achoco-pi-lsp  s✓ clean",
    " ex lsp-widget-b.ts  de fmt-failed:biomed fmt:oxfmt dclean",
    " dLSP spawning: pyright",
  ]);
});
