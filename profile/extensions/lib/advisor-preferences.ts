import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PreferencesExtraSection } from "./agent-preferences.ts";
import { buildPublishedPreferencesSections } from "./preference-providers.ts";

export const ADVISOR_PREFERENCES_PROVIDER_SYMBOL = Symbol.for(
  "choco-pi.advisor-preferences-provider",
);

export function buildAdvisorPreferencesSections(ctx: ExtensionContext): PreferencesExtraSection[] {
  return buildPublishedPreferencesSections(ADVISOR_PREFERENCES_PROVIDER_SYMBOL, ctx);
}
