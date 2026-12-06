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

export default function agentBrowserLazyEntry(pi: ExtensionAPI): void {
  let saved: { event: SessionStartEvent; ctx: ExtensionContext } | undefined;
  let ready = false;
  registerDeferredLoader(async () => {
    const loaded = await import("./index.ts");
    await loaded.default(pi);
    ready = true;
    if (saved) await loaded.replayAgentBrowserSessionStart(pi, saved.event, saved.ctx);
  });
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
    return loaded.replayAgentBrowserBeforeAgentStart(pi, event, ctx);
  });
  pi.on("session_before_compact", () => ensureDeferredStartup());
}
