import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PreferencesExtraSection } from "./agent-preferences.ts";
import {
  buildPublishedPreferencesSections,
  publishedOutcomeRunner,
  type PreferencesOutcomeRunner,
} from "./preference-providers.ts";

export const CODEX_OUTCOME_PREFIX = "codex:";
export const CODEX_PREFERENCES_PROVIDER_SYMBOL = Symbol.for("choco-pi.codex-preferences-provider");

export function codexOutcomeRunner(): PreferencesOutcomeRunner | undefined {
  return publishedOutcomeRunner(CODEX_PREFERENCES_PROVIDER_SYMBOL);
}

export function buildCodexPreferencesSections(ctx: ExtensionContext): PreferencesExtraSection[] {
  if (codexOutcomeRunner() === undefined) return [];
  return buildPublishedPreferencesSections(CODEX_PREFERENCES_PROVIDER_SYMBOL, ctx);
}
