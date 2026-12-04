import assert from "node:assert/strict";
import test from "node:test";
import type { RegisteredCommand } from "@earendil-works/pi-coding-agent";
import chocoPiHooks from "../src/extension.ts";
import { createHostFixtures, makeExtensionApi } from "./host-fixtures.ts";

type CommandOptions = Omit<RegisteredCommand, "name" | "sourceInfo">;

function registerCommands(): Map<string, CommandOptions> {
  const commands = new Map<string, CommandOptions>();
  chocoPiHooks(
    makeExtensionApi({
      registerCommand(name, options) {
        commands.set(name, options);
      },
    }),
  );
  return commands;
}

test("/add-dir confirms with a notice outside the TUI and stays quiet inside it", async () => {
  const host = createHostFixtures();
  const command = registerCommands().get("add-dir");
  assert.ok(command);
  for (const mode of ["tui", "rpc"] as const) {
    const notices: { message: string; level: string | undefined }[] = [];
    const ctx = host.makeCommandContext({
      cwd: process.cwd(),
      mode,
      thinkingLevel: "off",
      ui: host.makeUi({
        notify: (message, level) => {
          notices.push({ message, level });
        },
      }),
    });
    await command.handler("/tmp/extra", ctx);
    assert.deepEqual(
      notices,
      mode === "tui"
        ? []
        : [{ message: "Started DirectoryAdded hooks for /tmp/extra.", level: "info" }],
    );
  }
});
