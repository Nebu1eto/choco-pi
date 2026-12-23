import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { registerHostBridge } from "./lib/host-bridge/bridge.ts";
import { createProcessSources } from "./lib/host-bridge/sources.ts";

const PROJECT_TRUST_STATUS_KEY = "choco-pi.project-trust";

export default function hostBridge(pi: ExtensionAPI): void {
  const sources = createProcessSources();
  pi.on("session_start", (_event, ctx) => {
    if (process.env.CHOCO_PI_HOST !== "roam" || ctx.mode !== "rpc") return;
    if (sources.isChildSession(ctx.sessionManager.getSessionId())) return;
    const trusted = ctx.isProjectTrusted();
    ctx.ui.setStatus(PROJECT_TRUST_STATUS_KEY, JSON.stringify({ schema: 1, trusted }));
  });
  registerHostBridge(pi, {
    sources,
    environment: {
      host: process.env.CHOCO_PI_HOST,
      requestedSchema: process.env.CHOCO_PI_HOST_BRIDGE_SCHEMA,
    },
    clock: {
      now: () => Date.now(),
      setTimeout: (callback, ms) => {
        const handle = setTimeout(callback, ms);
        handle.unref();
        return () => {
          clearTimeout(handle);
        };
      },
    },
    warn: (message) => {
      console.warn(message);
    },
  });
}
