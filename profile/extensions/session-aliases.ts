import { unlink } from "node:fs/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { errorCode } from "@choco-pi/shared/value-guards";

export async function deleteSessionRecord(sessionFile: string | undefined): Promise<void> {
  if (!sessionFile) return;
  try {
    await unlink(sessionFile);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
}

export default function sessionAliases(pi: ExtensionAPI): void {
  pi.registerCommand("exit", {
    description: "Quit choco-pi (alias for /quit)",
    handler: (_args, ctx) =>
      new Promise<void>((resolve) => {
        if (ctx.mode !== "tui") ctx.ui.notify("Exiting Pi.", "info");
        ctx.shutdown();
        resolve();
      }),
  });

  pi.registerCommand("clear", {
    description: "Start a fresh session while preserving current history (alias for /new)",
    handler: async (_args, ctx) => {
      await ctx.waitForIdle();
      const result = await ctx.newSession(
        ctx.mode === "tui"
          ? undefined
          : {
              withSession: (fresh) =>
                new Promise<void>((resolve) => {
                  fresh.ui.notify("Started a new session.", "info");
                  resolve();
                }),
            },
      );
      if (result.cancelled) {
        ctx.ui.notify("Starting a new session was cancelled.", "info");
      }
    },
  });

  pi.registerCommand("delete", {
    description: "Permanently delete this session and exit",
    handler: async (_args, ctx) => {
      await ctx.waitForIdle();
      const confirmed = await ctx.ui.confirm(
        "Permanently delete this session?",
        "This deletes the Pi session record and exits. This cannot be undone.",
      );
      if (!confirmed) return;

      try {
        await deleteSessionRecord(ctx.sessionManager.getSessionFile());
        if (ctx.mode !== "tui") ctx.ui.notify("Deleted this session. Exiting Pi.", "info");
        ctx.shutdown();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`Session deletion failed: ${message}`, "error");
      }
    },
  });
}
