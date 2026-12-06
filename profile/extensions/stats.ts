import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { runDialogCommand } from "./lib/status-commands/dialog-registry.ts";
import { registerStatsTiming } from "./lib/stats/timing.ts";

type StatusCommandsModule = typeof import("./status-commands.ts");

let statusCommandsModule: Promise<StatusCommandsModule> | undefined;

function loadStatusCommands(): Promise<StatusCommandsModule> {
  statusCommandsModule ??= import("./status-commands.ts").catch((cause: unknown) => {
    statusCommandsModule = undefined;
    throw cause;
  });
  return statusCommandsModule;
}

export default function stats(pi: ExtensionAPI): void {
  registerStatsTiming(pi);
  pi.registerCommand("stats", {
    description:
      "Show token usage, metered cost, feature and model breakdown, and model speed (Statistics tab)",
    handler: async (_args, ctx) => {
      const thinkingLevel = pi.getThinkingLevel();
      await runDialogCommand(async (isCurrent) => {
        const { openStatusTab } = await loadStatusCommands();
        if (isCurrent()) await openStatusTab(ctx, thinkingLevel, "stats");
      });
    },
  });
}
