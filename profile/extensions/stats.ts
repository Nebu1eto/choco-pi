import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerStatsTiming } from "./lib/stats/timing.ts";

type StatusCommandsModule = typeof import("./status-commands.ts");

let statusCommandsModule: Promise<StatusCommandsModule> | undefined;

function loadStatusCommands(): Promise<StatusCommandsModule> {
  statusCommandsModule ??= import("./status-commands.ts");
  return statusCommandsModule;
}

export default function stats(pi: ExtensionAPI): void {
  registerStatsTiming(pi);
  pi.registerCommand("stats", {
    description:
      "Show token usage, metered cost, feature and model breakdown, and model speed (Statistics tab)",
    handler: async (_args, ctx) => {
      const thinkingLevel = pi.getThinkingLevel();
      const { openStatusTab } = await loadStatusCommands();
      await openStatusTab(ctx, thinkingLevel, "stats");
    },
  });
}
