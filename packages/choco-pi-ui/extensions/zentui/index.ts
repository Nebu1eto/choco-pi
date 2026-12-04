import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadConfig, refreshConfig } from "./config.ts";
import { emptyGitStatus } from "./git.ts";
import {
  registerSessionEvents,
  registerSessionStart,
  registerTurnSummaryRenderer,
} from "./session-events.ts";
import { SessionLifecycle } from "./session-lifecycle.ts";
import { registerZentuiPreferencesProvider } from "./settings-command.ts";
import { createSettingsDeps } from "./settings-deps.ts";
import { createInitialState } from "./state.ts";
import { installToolRendering } from "./tool-rendering.ts";
import { ZentuiRuntime } from "./zentui-runtime.ts";

export { activeFooterReferences } from "./footer-ownership.ts";

export default async function (pi: ExtensionAPI) {
  try {
    installToolRendering();
  } catch {}
  const state = createInitialState(emptyGitStatus());
  const lifecycle = new SessionLifecycle();

  await refreshConfig();
  const runtime = new ZentuiRuntime(pi, { state, lifecycle, config: loadConfig() });
  registerTurnSummaryRenderer(pi, runtime);
  registerSessionStart(pi, runtime);
  registerZentuiPreferencesProvider(createSettingsDeps(runtime));
  registerSessionEvents(pi, runtime);
}
