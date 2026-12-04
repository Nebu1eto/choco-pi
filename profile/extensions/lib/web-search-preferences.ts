import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PreferencesExtraSection } from "./agent-preferences.ts";
import { buildPublishedPreferencesSections } from "./preference-providers.ts";

export const WEB_SEARCH_PREFERENCES_PROVIDER_SYMBOL = Symbol.for(
  "choco-pi.web-search-preferences-provider",
);

export function buildWebSearchPreferencesSections(
  ctx: ExtensionContext,
): PreferencesExtraSection[] {
  return buildPublishedPreferencesSections(WEB_SEARCH_PREFERENCES_PROVIDER_SYMBOL, ctx);
}
