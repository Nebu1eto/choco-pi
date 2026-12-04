import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { AnthropicCompactionMode } from "./anthropic/mode.ts";
import type { XaiCompactionMode } from "./xai/mode.ts";

export const BACKGROUND_COMPACTION_PREFERENCES_PROVIDER_SYMBOL = Symbol.for(
  "choco-pi.background-compaction-preferences-provider",
);

const ROW_ID = "backgroundCompaction.enabled";
const ANTHROPIC_ROW_ID = "compactionAnthropic";
const ANTHROPIC_VALUES: readonly AnthropicCompactionMode[] = ["server-side", "choco-pi"];
const XAI_ROW_ID = "compactionXai";
const XAI_VALUES: readonly XaiCompactionMode[] = ["server-side", "choco-pi"];

export interface BackgroundCompactionPreferenceItem {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly currentValue: string;
  readonly values: string[];
}

export interface BackgroundCompactionPreferencesSection {
  readonly id: "backgroundCompaction";
  readonly label: "Background Compaction";
  readonly mergeInto: "agent";
  buildItems(): BackgroundCompactionPreferenceItem[];
  handleChange(id: string, newValue: string): { kind: "rebuild" };
}

export interface BackgroundCompactionPreferencesProvider {
  buildSections(ctx: ExtensionContext): BackgroundCompactionPreferencesSection[];
}

export interface AnthropicModeSwitch {
  mode(): AnthropicCompactionMode;
  set(mode: AnthropicCompactionMode, ctx: ExtensionContext): Promise<void>;
}

export interface XaiModeSwitch {
  mode(): XaiCompactionMode;
  set(mode: XaiCompactionMode, ctx: ExtensionContext): Promise<void>;
}

export interface BackgroundCompactionSwitch {
  enabled(): boolean;
  setEnabled(enabled: boolean, ctx: ExtensionContext): Promise<void>;
  readonly anthropic?: AnthropicModeSwitch | undefined;
  readonly xai?: XaiModeSwitch | undefined;
}

let changes: Promise<void> = Promise.resolve();

export async function waitForBackgroundCompactionPreferenceChanges(): Promise<void> {
  await changes;
}

function anthropicModeOf(value: string): AnthropicCompactionMode | undefined {
  return ANTHROPIC_VALUES.find((mode) => mode === value);
}

function xaiModeOf(value: string): XaiCompactionMode | undefined {
  return XAI_VALUES.find((mode) => mode === value);
}

interface ShownSection {
  enabled: boolean;
  anthropicMode: AnthropicCompactionMode | undefined;
  xaiMode: XaiCompactionMode | undefined;
}

function enabledRow(enabled: boolean): BackgroundCompactionPreferenceItem {
  return {
    id: ROW_ID,
    label: "Background compaction",
    description:
      "Turns on background compaction. Text summaries always run; the native Codex and Anthropic lanes follow the OpenAI and Anthropic compaction rows. Saved in settings.json under chocoPi.backgroundCompaction.",
    currentValue: enabled ? "on" : "off",
    values: ["off", "on"],
  };
}

function anthropicRows(
  mode: AnthropicCompactionMode | undefined,
): BackgroundCompactionPreferenceItem[] {
  if (mode === undefined) return [];
  return [
    {
      id: ANTHROPIC_ROW_ID,
      label: "Anthropic compaction",
      description:
        "server-side uses Anthropic's on-demand compaction (OAuth, supported Claude models) and falls back to choco-pi's local summary on failure; choco-pi summarizes locally.",
      currentValue: mode,
      values: [...ANTHROPIC_VALUES],
    },
  ];
}

function xaiRows(mode: XaiCompactionMode | undefined): BackgroundCompactionPreferenceItem[] {
  if (mode === undefined) return [];
  return [
    {
      id: XAI_ROW_ID,
      label: "xAI compaction",
      description:
        "server-side uses xAI's /responses/compact (Grok models on api.x.ai) and falls back to choco-pi's local summary on failure; choco-pi summarizes locally.",
      currentValue: mode,
      values: [...XAI_VALUES],
    },
  ];
}

function changeXaiMode(
  feature: BackgroundCompactionSwitch,
  ctx: ExtensionContext,
  shown: ShownSection,
  value: string,
): void {
  const xai = feature.xai;
  const mode = xaiModeOf(value);
  if (mode === undefined || xai === undefined) return;
  shown.xaiMode = mode;
  changes = changes
    .then(() => xai.set(mode, ctx))
    .then(() => {
      shown.xaiMode = xai.mode();
      shown.enabled = feature.enabled();
    });
}

function changeAnthropicMode(
  feature: BackgroundCompactionSwitch,
  ctx: ExtensionContext,
  shown: ShownSection,
  value: string,
): void {
  const anthropic = feature.anthropic;
  const mode = anthropicModeOf(value);
  if (mode === undefined || anthropic === undefined) return;
  shown.anthropicMode = mode;
  changes = changes
    .then(() => anthropic.set(mode, ctx))
    .then(() => {
      shown.anthropicMode = anthropic.mode();
      shown.enabled = feature.enabled();
    });
}

function changeEnabled(
  feature: BackgroundCompactionSwitch,
  ctx: ExtensionContext,
  shown: ShownSection,
  value: string,
): void {
  if (value !== "on" && value !== "off") return;
  const enabled = value === "on";
  shown.enabled = enabled;
  changes = changes
    .then(() => feature.setEnabled(enabled, ctx))
    .then(() => {
      shown.enabled = feature.enabled();
    });
}

type SectionChange = (
  feature: BackgroundCompactionSwitch,
  ctx: ExtensionContext,
  shown: ShownSection,
  value: string,
) => void;

const SECTION_CHANGES = new Map<string, SectionChange>([
  [XAI_ROW_ID, changeXaiMode],
  [ANTHROPIC_ROW_ID, changeAnthropicMode],
  [ROW_ID, changeEnabled],
]);

function buildSection(
  feature: BackgroundCompactionSwitch,
  ctx: ExtensionContext,
): BackgroundCompactionPreferencesSection {
  const shown: ShownSection = {
    enabled: feature.enabled(),
    anthropicMode: feature.anthropic?.mode(),
    xaiMode: feature.xai?.mode(),
  };
  return {
    id: "backgroundCompaction",
    label: "Background Compaction",
    mergeInto: "agent",
    buildItems: () => [
      enabledRow(shown.enabled),
      ...anthropicRows(shown.anthropicMode),
      ...xaiRows(shown.xaiMode),
    ],
    handleChange: (id, newValue) => {
      SECTION_CHANGES.get(id)?.(feature, ctx, shown, newValue);
      return { kind: "rebuild" };
    },
  };
}

export function publishBackgroundCompactionPreferences(
  feature: BackgroundCompactionSwitch,
): () => void {
  const provider: BackgroundCompactionPreferencesProvider = {
    buildSections: (ctx) => [buildSection(feature, ctx)],
  };
  Object.defineProperty(globalThis, BACKGROUND_COMPACTION_PREFERENCES_PROVIDER_SYMBOL, {
    value: provider,
    configurable: true,
  });
  return () => {
    const current: unknown = Object.getOwnPropertyDescriptor(
      globalThis,
      BACKGROUND_COMPACTION_PREFERENCES_PROVIDER_SYMBOL,
    )?.value;
    if (current === provider) {
      Reflect.deleteProperty(globalThis, BACKGROUND_COMPACTION_PREFERENCES_PROVIDER_SYMBOL);
    }
  };
}
