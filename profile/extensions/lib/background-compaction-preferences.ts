import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PreferencesExtraSection } from "./agent-preferences.ts";
import { buildPublishedPreferencesSections } from "./preference-providers.ts";

export const BACKGROUND_COMPACTION_PREFERENCES_PROVIDER_SYMBOL = Symbol.for(
  "choco-pi.background-compaction-preferences-provider",
);

export function buildBackgroundCompactionPreferencesSections(
  ctx: ExtensionContext,
): PreferencesExtraSection[] {
  return buildPublishedPreferencesSections(BACKGROUND_COMPACTION_PREFERENCES_PROVIDER_SYMBOL, ctx);
}
