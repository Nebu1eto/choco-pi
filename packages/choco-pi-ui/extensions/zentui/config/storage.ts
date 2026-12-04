import {
  chocoPiSectionLocation,
  formatLegacyMigrationDiagnostic,
  migrateLegacySettings,
  readChocoPiSectionResult,
  type SettingsValue,
  updateChocoPiSection,
} from "@choco-pi/shared/agent-settings";
import { isJsonObject, parseJsonValue } from "@choco-pi/shared/json";
import { readGlobalSlot, writeGlobalSlot } from "@choco-pi/shared/symbols";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { type BoundaryValue, isObjectValue, isString } from "../runtime-values.ts";
import { legacyConfigPaths, UI_SETTINGS_SECTION } from "./defaults.ts";
import { type ConfigRecord, isRecord } from "./parse.ts";
import {
  mergeConfig,
  recordValue,
  resolveComponents,
  unsupportedSelectedStyleId,
} from "./resolve.ts";
import type { ComponentStyleOwner, ComponentsConfig, PolishedTuiConfig } from "./types.ts";

const CONFIG_STORE_KEY = Symbol.for("choco-pi.zentui-config-store");

type ConfigSnapshot = { agentDir: string; record: ConfigRecord };

type ConfigStore = { snapshot: ConfigSnapshot | undefined; queue: Promise<void> };

type SectionRead = { record: ConfigRecord; warning?: string };

function isConfigSnapshot(value: BoundaryValue): value is ConfigSnapshot {
  return (
    isObjectValue(value) &&
    "agentDir" in value &&
    isString(value.agentDir) &&
    "record" in value &&
    isRecord(value.record)
  );
}

function isConfigStore(value: BoundaryValue): value is ConfigStore {
  return (
    isObjectValue(value) &&
    "queue" in value &&
    value.queue instanceof Promise &&
    "snapshot" in value &&
    (value.snapshot === undefined || isConfigSnapshot(value.snapshot))
  );
}

function configStore(): ConfigStore {
  const existing = readGlobalSlot(CONFIG_STORE_KEY);
  if (isConfigStore(existing)) return existing;
  const created: ConfigStore = { snapshot: undefined, queue: Promise.resolve() };
  writeGlobalSlot(CONFIG_STORE_KEY, created);
  return created;
}

function serialized<Result>(task: () => Promise<Result>): Promise<Result> {
  const store = configStore();
  const run = store.queue.then(task);
  store.queue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function settingsRecordOf(record: ConfigRecord): ConfigRecord & SettingsValue {
  const copy = parseJsonValue(JSON.stringify(record));
  return isJsonObject(copy) ? copy : {};
}

function mergedRecord(record: ConfigRecord): PolishedTuiConfig {
  return mergeConfig(settingsRecordOf(record));
}

function sectionLabel(agentDir: string): string {
  return chocoPiSectionLocation(agentDir, UI_SETTINGS_SECTION);
}

function editableRecord(current: SettingsValue | undefined, agentDir: string): ConfigRecord {
  if (current === undefined) return {};
  if (isRecord(current)) return current;
  throw new Error(
    `Refusing to save choco-ui settings because ${sectionLabel(agentDir)} is not a JSON object; fix or remove it first.`,
  );
}

async function migrateLegacyConfig(agentDir: string): Promise<string | undefined> {
  const result = await migrateLegacySettings({
    agentDir,
    section: UI_SETTINGS_SECTION,
    legacyPaths: legacyConfigPaths(agentDir),
    convert: (legacy) =>
      isJsonObject(legacy)
        ? { kind: "converted", value: legacy }
        : { kind: "rejected", reason: "it is not a JSON object" },
  });
  return formatLegacyMigrationDiagnostic(result, "choco-ui");
}

async function readSectionRecord(agentDir: string): Promise<SectionRead> {
  const read = await readChocoPiSectionResult(agentDir, UI_SETTINGS_SECTION);
  if (read.kind === "absent") return { record: {} };
  if (read.kind === "invalid") {
    return {
      record: {},
      warning: `${read.diagnostic}; choco-ui uses default settings until it is fixed.`,
    };
  }
  if (isJsonObject(read.value)) return { record: read.value };
  return {
    record: {},
    warning: `${sectionLabel(agentDir)} is not a JSON object; choco-ui uses default settings until it is fixed.`,
  };
}

export function refreshConfig(agentDir: string = getAgentDir()): Promise<string | undefined> {
  return serialized(async () => {
    const migrationWarning = await migrateLegacyConfig(agentDir);
    let read: SectionRead;
    try {
      read = await readSectionRecord(agentDir);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      read = {
        record: {},
        warning: `Could not read ${sectionLabel(agentDir)}: ${detail}`,
      };
    }
    configStore().snapshot = { agentDir, record: read.record };
    return read.warning ?? migrationWarning;
  });
}

export function mutateConfig(
  agentDir: string,
  mutate: (record: ConfigRecord) => void,
): Promise<PolishedTuiConfig> {
  return serialized(async () => {
    const stored = await updateChocoPiSection(agentDir, UI_SETTINGS_SECTION, (current) => {
      const record = editableRecord(current, agentDir);
      mutate(record);
      return settingsRecordOf(record);
    });
    const record = isRecord(stored) ? stored : {};
    configStore().snapshot = { agentDir, record };
    return mergedRecord(record);
  });
}

export function loadConfig(): PolishedTuiConfig {
  return mergedRecord(configStore().snapshot?.record ?? {});
}

function overlayKnown(raw: BoundaryValue, known: BoundaryValue): BoundaryValue {
  if (!isRecord(known)) return known;
  const output: ConfigRecord = isRecord(raw) ? { ...raw } : {};
  for (const [key, value] of Object.entries(known)) {
    Object.defineProperty(output, key, {
      value: overlayKnown(output[key], value),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return output;
}

type PreservedStyleIds = {
  editor?: string;
  userMessages?: string;
  selectorBorders?: string;
  footer?: string;
};

const STYLE_OWNERS: readonly ComponentStyleOwner[] = [
  "editor",
  "userMessages",
  "selectorBorders",
  "footer",
];

function unknownSelectedStyleIds(record: ConfigRecord): PreservedStyleIds {
  return {
    editor: unsupportedSelectedStyleId(record, "editor"),
    userMessages: unsupportedSelectedStyleId(record, "userMessages"),
    selectorBorders: unsupportedSelectedStyleId(record, "selectorBorders"),
    footer: unsupportedSelectedStyleId(record, "footer"),
  };
}

function restoreUnknownSelectedStyleIds(
  record: ConfigRecord,
  preserved: PreservedStyleIds,
  replacedStyle?: ComponentStyleOwner,
): void {
  const components = recordValue(record.components);
  for (const owner of STYLE_OWNERS) {
    const style = preserved[owner];
    if (style === undefined || owner === replacedStyle) continue;
    const component = recordValue(components[owner]);
    component.style = style;
    components[owner] = component;
  }
  record.components = components;
}

export function saveComponentsMutation(
  update: (components: ComponentsConfig) => void,
  agentDir: string,
  cleanupRaw?: (record: ConfigRecord) => void,
  replacedStyle?: ComponentStyleOwner,
): Promise<PolishedTuiConfig> {
  return mutateConfig(agentDir, (record) => {
    const preservedStyles = unknownSelectedStyleIds(record);
    const components = mergeConfig(record).components;
    update(components);
    const normalized = resolveComponents({ components });
    record.components = overlayKnown(record.components, normalized);
    restoreUnknownSelectedStyleIds(record, preservedStyles, replacedStyle);
    cleanupRaw?.(record);
  });
}

export function deleteLegacyEditorCopyFriendly(record: ConfigRecord): void {
  const components = record.components;
  if (!isRecord(components)) return;
  const editor = components.editor;
  if (!isRecord(editor)) return;
  const styles = editor.styles;
  if (!isRecord(styles)) return;
  const polished = styles.polished;
  if (isRecord(polished)) delete polished.copyFriendly;
}

export function deleteLegacyFooterEnabled(record: ConfigRecord): void {
  const components = record.components;
  if (!isRecord(components)) return;
  const footer = components.footer;
  if (isRecord(footer)) delete footer.enabled;
}

export function deleteLegacyMessageCopyFriendly(record: ConfigRecord): void {
  const components = record.components;
  if (!isRecord(components)) return;
  const userMessages = components.userMessages;
  if (!isRecord(userMessages)) return;
  const styles = userMessages.styles;
  if (!isRecord(styles)) return;
  const framed = styles.framed;
  if (isRecord(framed)) delete framed.copyFriendly;
}
