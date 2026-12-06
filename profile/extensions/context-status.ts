import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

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
      const loaded = await import("./status-commands.ts");
      await loaded.openStatusTab(ctx, pi.getThinkingLevel(), "context", mode === "all");
    },
  });
}
