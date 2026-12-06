import type {
  BeforeAgentStartEvent,
  ExtensionAPI,
  ExtensionContext,
  SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import {
  ensureDeferredStartup,
  registerDeferredLoader,
  scheduleDeferredStartup,
} from "@choco-pi/shared/deferred-startup";

function registerDeferredCommand(pi: ExtensionAPI, name: string, description: string): void {
  let forwarding = false;
  pi.registerCommand(name, {
    description,
    handler: async (args: string) => {
      if (forwarding) return;
      await ensureDeferredStartup();
      forwarding = true;
      try {
        const text = args.length > 0 ? "/" + name + " " + args : "/" + name;
        pi.sendUserMessage(text, { expandPromptTemplates: true });
      } finally {
        forwarding = false;
      }
    },
  });
}

export default function goalLazyEntry(pi: ExtensionAPI): void {
  let saved: { event: SessionStartEvent; ctx: ExtensionContext } | undefined;
  let ready = false;
  registerDeferredLoader(async () => {
    const loaded = await import("./index.ts");
    loaded.default(pi);
    ready = true;
    if (saved) await loaded.replayGoalSessionStart(saved.event, saved.ctx);
  });
  registerDeferredCommand(
    pi,
    "goal",
    "Show or manage the current choco-pi goal; /goal <objective> sets the objective verbatim and starts it, or amends the current goal.",
  );
  pi.on("session_start", (event: SessionStartEvent, ctx: ExtensionContext) => {
    saved = { event, ctx };
  });
  pi.on("resources_discover", () => {
    scheduleDeferredStartup();
  });
  pi.on("input", () => ensureDeferredStartup());
  pi.on("before_agent_start", async (event: BeforeAgentStartEvent, ctx: ExtensionContext) => {
    const alreadyReady = ready;
    await ensureDeferredStartup();
    if (alreadyReady) return;
    const loaded = await import("./index.ts");
    return loaded.replayGoalBeforeAgentStart(event, ctx);
  });
  pi.on("session_before_compact", () => ensureDeferredStartup());
}
