import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readGlobalSlot } from "@choco-pi/shared/symbols";
import { errorMessage } from "@choco-pi/shared/value-guards";
import { Input, type SettingItem } from "@earendil-works/pi-tui";
import { modelPickerSubmenu } from "../../choco-pi-ui/extensions/zentui/model-picker.ts";
import type { ModelChoice } from "../../choco-pi-ui/extensions/zentui/model-search.ts";
import { EFFORTS, type AdvisorSettings, writeGlobalAdvisorSettings } from "./settings.ts";

export const ADVISOR_PREFERENCES_PROVIDER_SYMBOL = Symbol.for(
  "choco-pi.advisor-preferences-provider",
);
export type AdvisorSettingsChange = { kind: "update" } | { kind: "rebuild" };
export interface AdvisorPreferencesSection {
  id: "advisor";
  label: "Advisor Agent";
  buildItems: () => SettingItem[];
  handleChange: (id: string, newValue: string) => AdvisorSettingsChange;
}
export interface AdvisorPreferencesProvider {
  buildSections: (ctx: ExtensionContext) => AdvisorPreferencesSection[];
}
export interface AdvisorPreferencesOptions {
  agentDir: string;
  settings: AdvisorSettings;
  models: string[];
  modelDetails?: ReadonlyMap<string, { label?: string; rank?: number }>;
  ctx?: { hasUI: boolean; ui: Pick<ExtensionContext["ui"], "notify"> };
  isActive?: () => boolean;
}
interface SettingDefinition {
  id: string;
  label: string;
  description: string;
  currentValue: (settings: AdvisorSettings) => string;
  values: () => string[] | undefined;
  apply: (value: string) => Partial<AdvisorSettings> | undefined;
}

interface AdvisorModelChoice {
  provider: string;
  id: string;
}

function choiceKey(model: AdvisorModelChoice): string {
  return `${model.provider}/${model.id}`.toLowerCase();
}

export function listAdvisorModelChoices(
  available: readonly AdvisorModelChoice[],
  current: string,
  scoped: readonly AdvisorModelChoice[] = [],
): string[] {
  const allowed = new Set(scoped.map(choiceKey));
  const candidates = [...available]
    .sort((left, right) =>
      left.provider === right.provider
        ? left.id.localeCompare(right.id)
        : left.provider.localeCompare(right.provider),
    )
    .filter((model) => allowed.size === 0 || allowed.has(choiceKey(model)))
    .map((model) => `${model.provider}/${model.id}`);
  return [...new Set([current, ...candidates])];
}

const definitions: SettingDefinition[] = [
  {
    id: "enabled",
    label: "Advisor enabled",
    description: "Allow inline advisor consults.",
    currentValue: (settings) => (settings.enabled ? "on" : "off"),
    values: () => ["off", "on"],
    apply: (value) => (value === "on" || value === "off" ? { enabled: value === "on" } : undefined),
  },
  {
    id: "model",
    label: "Advisor model",
    description: "Provider/model used for fresh advisor leaves.",
    currentValue: (settings) => settings.model,
    values: () => undefined,
    apply: (value) => (value.trim() ? { model: value.trim() } : undefined),
  },
  {
    id: "effort",
    label: "Advisor effort",
    description: "Reasoning effort requested for the advisor.",
    currentValue: (settings) => settings.effort,
    values: () => [...EFFORTS],
    apply: (value) => {
      const effort = EFFORTS.find((candidate) => candidate === value);
      return effort === undefined ? undefined : { effort };
    },
  },
  {
    id: "maxUses",
    label: "Advisor per-turn cap",
    description: "Enter a positive integer; 0 or empty means unlimited.",
    currentValue: (settings) => String(settings.maxUses ?? 0),
    values: () => undefined,
    apply: (value) => {
      if (!/^\d*$/.test(value.trim())) return undefined;
      const number = Number(value.trim());
      return Number.isSafeInteger(number) && number >= 0
        ? { maxUses: number === 0 ? undefined : number }
        : undefined;
    },
  },
];

let writeQueue: Promise<void> = Promise.resolve();
let writeError: string | undefined;

export function surfaceAdvisorWriteError(
  ctx: Pick<ExtensionContext, "hasUI"> & { ui: Pick<ExtensionContext["ui"], "notify"> },
): void {
  if (!writeError || !ctx.hasUI) return;
  const message = writeError;
  writeError = undefined;
  ctx.ui.notify(message, "warning");
}

export async function waitForAdvisorWrites(): Promise<void> {
  await writeQueue;
}

export { waitForAdvisorWrites as drainWriteQueueForTests };

function pickerChoice(
  value: string,
  modelDetails: AdvisorPreferencesOptions["modelDetails"],
): ModelChoice {
  const separator = value.indexOf("/");
  const details = modelDetails?.get(value);
  return {
    provider: value.slice(0, separator),
    id: value.slice(separator + 1),
    label: details?.label,
    rank: details?.rank,
  };
}

export function buildAdvisorPreferencesSection(
  options: AdvisorPreferencesOptions,
): AdvisorPreferencesSection {
  let settings = { ...options.settings };
  const agentDir = options.agentDir;
  return {
    id: "advisor",
    label: "Advisor Agent",
    buildItems: () =>
      definitions.map((definition) => {
        const item: SettingItem = {
          id: `advisor.${definition.id}`,
          label: definition.label,
          description: definition.description,
          currentValue: definition.currentValue(settings),
          values: definition.values(),
        };
        if (definition.id === "model") {
          item.submenu = (current, done) =>
            modelPickerSubmenu({
              choices: [settings.model, ...options.models].map((value) =>
                pickerChoice(value, options.modelDetails),
              ),
              onPick: done,
            })(current, (value) => {
              if (value === undefined) done();
            });
        }
        if (definition.id === "maxUses") {
          item.submenu = (current, done) => {
            const input = new Input({ prompt: "Max uses (0 = unlimited): " });
            input.setValue(current);
            input.onSubmit = (value) => {
              if (definition.apply(value)) done(value);
            };
            input.onEscape = () => {
              done();
            };
            return input;
          };
        }
        return item;
      }),
    handleChange: (id, newValue) => {
      const definition = definitions.find((candidate) => `advisor.${candidate.id}` === id);
      const partial = definition?.apply(newValue);
      if (!partial) {
        if (options.ctx?.hasUI) options.ctx.ui.notify("Invalid advisor setting", "warning");
        return { kind: "rebuild" };
      }
      const previous = { ...settings };
      settings = { ...settings, ...partial };
      Object.assign(options.settings, partial);
      writeQueue = writeQueue.then(async () => {
        try {
          await writeGlobalAdvisorSettings(agentDir, partial);
        } catch (error) {
          writeError = `Could not save advisor settings: ${errorMessage(error)}`;
          if (partial.enabled !== undefined && settings.enabled === partial.enabled)
            settings.enabled = options.settings.enabled = previous.enabled;
          if (partial.model !== undefined && settings.model === partial.model)
            settings.model = options.settings.model = previous.model;
          if (partial.effort !== undefined && settings.effort === partial.effort)
            settings.effort = options.settings.effort = previous.effort;
          if ("maxUses" in partial && settings.maxUses === partial.maxUses)
            settings.maxUses = options.settings.maxUses = previous.maxUses;
          if ((!options.isActive || options.isActive()) && options.ctx?.hasUI)
            surfaceAdvisorWriteError(options.ctx);
        }
      });
      return { kind: "rebuild" };
    },
  };
}

export function registerAdvisorPreferencesProvider(
  agentDir: string,
  settingsByCwd: Map<string, AdvisorSettings>,
  isActive: () => boolean,
): (() => void) | undefined {
  const registered = () => readGlobalSlot(ADVISOR_PREFERENCES_PROVIDER_SYMBOL);
  if (registered() !== undefined) return undefined;
  const provider: AdvisorPreferencesProvider = {
    buildSections: (ctx) => {
      if (!isActive()) return [];
      const settings = settingsByCwd.get(ctx.cwd);
      if (settings === undefined) return [];
      surfaceAdvisorWriteError(ctx);
      const available = ctx.modelRegistry.getAvailable();
      const models = listAdvisorModelChoices(
        available,
        settings.model,
        ctx.scopedModels.map(({ model }) => model),
      );
      const modelDetails = new Map(
        available.map((model) => [
          `${model.provider}/${model.id}`,
          { label: model.label, rank: model.rank },
        ]),
      );
      return [
        buildAdvisorPreferencesSection({ agentDir, settings, models, modelDetails, ctx, isActive }),
      ];
    },
  };
  Object.defineProperty(globalThis, ADVISOR_PREFERENCES_PROVIDER_SYMBOL, {
    configurable: true,
    writable: true,
    value: provider,
  });
  return () => {
    if (registered() === provider)
      Reflect.deleteProperty(globalThis, ADVISOR_PREFERENCES_PROVIDER_SYMBOL);
  };
}
