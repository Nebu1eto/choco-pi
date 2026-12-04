import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PreferencesExtraSection } from "./agent-preferences.ts";
import { buildPublishedPreferencesSections } from "./preference-providers.ts";

export const SYNTHETIC_PREFERENCES_PROVIDER_SYMBOL = Symbol.for(
  "choco-pi.synthetic-preferences-provider",
);

export function buildSyntheticPreferencesSections(
  ctx: ExtensionContext,
): PreferencesExtraSection[] {
  return buildPublishedPreferencesSections(SYNTHETIC_PREFERENCES_PROVIDER_SYMBOL, ctx);
}
