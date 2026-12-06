import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { runDialogCommand } from "./lib/status-commands/dialog-registry.ts";

type StatusCommandsModule = typeof import("./status-commands.ts");

let statusCommandsModule: Promise<StatusCommandsModule> | undefined;

function loadStatusCommands(): Promise<StatusCommandsModule> {
  statusCommandsModule ??= import("./status-commands.ts").catch((cause: unknown) => {
    statusCommandsModule = undefined;
    throw cause;
  });
  return statusCommandsModule;
}

export default function contextStatus(pi: ExtensionAPI): void {
  pi.registerCommand("context", {
    description: "Show context usage by prompt, tools, MCP, agents, files, skills, and messages",
    getArgumentCompletions: (prefix) =>
      "all".startsWith(prefix.trim().toLowerCase())
        ? [{ value: "all", label: "all", description: "Expand inventories" }]
        : null,
    handler: async (args, ctx) => {
      const mode = args.trim().toLowerCase();
      if (mode && mode !== "all") {
        ctx.ui.notify("Usage: /context [all]", "warning");
        return;
      }
      const thinkingLevel = pi.getThinkingLevel();
      await runDialogCommand(async (isCurrent) => {
        const { openStatusTab } = await loadStatusCommands();
        if (isCurrent()) await openStatusTab(ctx, thinkingLevel, "context", mode === "all");
      });
    },
  });
}
