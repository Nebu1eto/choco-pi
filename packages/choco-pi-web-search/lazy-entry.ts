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

export default function webSearchLazyEntry(pi: ExtensionAPI): void {
  let saved: ExtensionContext | undefined;
  registerDeferredLoader(async () => {
    const loaded = await import("./extension.ts");
    await loaded.default(pi);
    if (saved) loaded.replayWebSearchSessionStart(saved);
  });
  const ensure = (): Promise<void> => ensureDeferredStartup();
  registerDeferredCommand(pi, "search", "Search the web", ensure);
  pi.on("session_start", (_event: SessionStartEvent, ctx: ExtensionContext) => {
    saved = ctx;
  });
  pi.on("resources_discover", () => {
    scheduleDeferredStartup();
  });
  pi.on("input", () => ensure());
  pi.on("before_agent_start", () => ensure());
}
