import type {
  ExtensionAPI,
  ExtensionContext,
  SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import {
  ensureDeferredStartup,
  registerDeferredLoader,
  scheduleDeferredStartup,
} from "@choco-pi/shared/deferred-startup";

function registerDeferredCommand(
  pi: ExtensionAPI,
  name: string,
  description: string,
  ensure: () => Promise<void>,
): void {
  let forwarding = false;
  pi.registerCommand(name, {
    description,
    handler: async (args: string) => {
      if (forwarding) return;
      await ensure();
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

export default function computerUseLazyEntry(pi: ExtensionAPI): void {
  let saved: { event: SessionStartEvent; ctx: ExtensionContext } | undefined;
  registerDeferredLoader(async () => {
    const loaded = await import("./computer-use.ts");
    loaded.default(pi);
    if (saved) await loaded.replayComputerUseSessionStart(saved.event, saved.ctx);
  });
  const ensure = (): Promise<void> => ensureDeferredStartup();
  registerDeferredCommand(
    pi,
    "computer-use",
    "Show pi-computer-use configuration; grant ask|always|off sets the prompt mode",
    ensure,
  );
  pi.on("session_start", (event: SessionStartEvent, ctx: ExtensionContext) => {
    saved = { event, ctx };
  });
  pi.on("resources_discover", () => {
    scheduleDeferredStartup();
  });
  pi.on("input", () => ensure());
  pi.on("before_agent_start", () => ensure());
}
