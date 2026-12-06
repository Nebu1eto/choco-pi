import type {
  ExtensionAPI,
  ExtensionContext,
  SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { inChildSessionContext } from "./child-context.ts";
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

export default async function subagentsLazyEntry(pi: ExtensionAPI): Promise<void> {
  if (inChildSessionContext()) {
    const loaded = await import("./index.ts");
    await loaded.default(pi);
    return;
  }
  let saved: { event: SessionStartEvent; ctx: ExtensionContext } | undefined;
  registerDeferredLoader(async () => {
    const loaded = await import("./index.ts");
    await loaded.default(pi);
    if (saved) loaded.replaySubagentsSessionStart(saved.event, saved.ctx);
  });
  const ensure = (): Promise<void> => ensureDeferredStartup();
  registerDeferredCommand(pi, "agents", "Subagent controls", ensure);
  registerDeferredCommand(
    pi,
    "btw",
    "Ask a subagent without interrupting the main session",
    ensure,
  );
  registerDeferredCommand(pi, "review-continue", "Continue a review", ensure);
  registerDeferredCommand(pi, "verify-continue", "Continue a verification", ensure);
  pi.on("session_start", (event: SessionStartEvent, ctx: ExtensionContext) => {
    saved = { event, ctx };
  });
  pi.on("resources_discover", () => {
    scheduleDeferredStartup();
  });
  pi.on("input", () => ensure());
  pi.on("before_agent_start", () => ensure());
  pi.on("session_before_compact", () => ensure());
}
