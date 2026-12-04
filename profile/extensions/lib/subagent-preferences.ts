import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PreferencesExtraSection } from "./agent-preferences.ts";
import { buildPublishedPreferencesSections } from "./preference-providers.ts";

export const SUBAGENTS_PREFERENCES_PROVIDER_SYMBOL = Symbol.for(
  "choco-pi.subagents-preferences-provider",
);

export function buildSubagentPreferencesSections(ctx: ExtensionContext): PreferencesExtraSection[] {
  return buildPublishedPreferencesSections(SUBAGENTS_PREFERENCES_PROVIDER_SYMBOL, ctx);
}
