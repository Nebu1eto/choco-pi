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

export default function compactionLazyEntry(pi: ExtensionAPI): void {
  let saved: ExtensionContext | undefined;
  registerDeferredLoader(async () => {
    const loaded = await import("./index.ts");
    loaded.default(pi);
    if (saved) await loaded.replayCompactionSessionStart(saved);
  });
  const ensure = (): Promise<void> => ensureDeferredStartup();
  registerDeferredCommand(
    pi,
    "compaction-allow-loss",
    "Allow compaction to summarize without the latest opaque server-side checkpoint (this session only)",
    ensure,
  );
  pi.on("session_start", (_event: SessionStartEvent, ctx: ExtensionContext) => {
    saved = ctx;
  });
  pi.on("resources_discover", () => {
    scheduleDeferredStartup();
  });
  pi.on("input", () => ensure());
  pi.on("before_agent_start", () => ensure());
  pi.on("session_before_compact", () => ensure());
}
