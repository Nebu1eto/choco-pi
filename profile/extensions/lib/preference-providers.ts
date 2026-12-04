import { readGlobalSlot } from "@choco-pi/shared/symbols";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { compile, obj, opt, str } from "@earendil-works/pi-schema";
import type { PreferencesExtraSection, PreferencesOutcomeFocus } from "./agent-preferences.ts";
import {
  isFunction,
  isRuntimeArray,
  isRuntimeRecord,
  isString,
  type RuntimeRecord,
  type RuntimeValue,
} from "./runtime-values.ts";

export type PreferencesOutcomeRunner = (
  outcome: string,
  ctx: ExtensionContext,
) => Promise<PreferencesOutcomeFocus | undefined>;

const isOutcomeFocus = compile(
  obj({ section: opt(str()), focusId: opt(str()) }, { open: true }),
).check;

function publishedProvider(symbol: symbol): RuntimeRecord | undefined {
  const provider = readGlobalSlot(symbol);
  return isRuntimeRecord(provider) ? provider : undefined;
}

function isPreferencesSection(value: RuntimeValue): value is PreferencesExtraSection {
  return (
    isRuntimeRecord(value) &&
    isString(value.id) &&
    isString(value.label) &&
    (value.mergeInto === undefined || isString(value.mergeInto)) &&
    isFunction(value.buildItems) &&
    isFunction(value.handleChange)
  );
}

/** Reads the Preferences sections a package publishes under `symbol`; a missing, failing or malformed provider contributes none, and malformed sections are skipped. */
export function buildPublishedPreferencesSections(
  symbol: symbol,
  ctx: ExtensionContext,
): PreferencesExtraSection[] {
  const provider = publishedProvider(symbol);
  const buildSections = provider?.buildSections;
  if (!isFunction(buildSections)) return [];
  try {
    const sections = buildSections.call(provider, ctx);
    return isRuntimeArray(sections) ? sections.filter(isPreferencesSection) : [];
  } catch {
    return [];
  }
}

/** Returns the outcome handler a package publishes under `symbol`, or `undefined` when it publishes none. */
export function publishedOutcomeRunner(symbol: symbol): PreferencesOutcomeRunner | undefined {
  const provider = publishedProvider(symbol);
  const runOutcome = provider?.runOutcome;
  if (!isFunction(runOutcome)) return undefined;
  return async (outcome, ctx) => {
    const focus = await Promise.resolve(runOutcome.call(provider, outcome, ctx));
    return isOutcomeFocus(focus) ? focus : undefined;
  };
}
