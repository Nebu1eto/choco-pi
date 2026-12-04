import { boundElectronProbeString } from "../../electron/cdp.ts";
import {
  hasRuntimeType,
  isRecord,
  isRuntimeArray,
  type RuntimeRecord,
  type RuntimeValue,
} from "../../parsing.ts";
import { extractRefSnapshotFromData, type SessionRefSnapshot } from "../../session-page-state.ts";
import type { runSessionCommandData } from "../browser-run/session-state.ts";

const ELECTRON_PROBE_MAX_TABS = 6;
const ELECTRON_PROBE_MAX_REF_IDS = 20;
const ELECTRON_PROBE_MAX_SNAPSHOT_LINES = 12;
const ELECTRON_PROBE_MAX_SNAPSHOT_CHARS = 1_600;

export type ElectronProbeCommandData = Awaited<ReturnType<typeof runSessionCommandData>>;

export interface ElectronProbeFocusedElement {
  ariaLabel?: string;
  id?: string;
  isContentEditable?: boolean;
  name?: string;
  placeholder?: string;
  role?: string;
  tagName?: string;
  textLength?: number;
  textPreview?: string;
  title?: string;
  type?: string;
  valueLength?: number;
}

export interface ElectronProbeTab {
  active?: boolean;
  index?: number;
  tabId?: string;
  title?: string;
  type?: string;
  url?: string;
}

export interface ElectronProbeSnapshotSummary {
  lineCount: number;
  omittedLineCount?: number;
  omittedRefCount?: number;
  refCount: number;
  refIds: string[];
  text?: string;
}

export interface ElectronProbeResult {
  activeTab?: ElectronProbeTab;
  errors?: string[];
  focusedElement?: ElectronProbeFocusedElement;
  refSnapshot?: SessionRefSnapshot;
  sessionName: string;
  snapshot?: ElectronProbeSnapshotSummary;
  status: "partial" | "succeeded";
  summary: string;
  tabs?: {
    omittedCount?: number;
    shown: ElectronProbeTab[];
    total: number;
  };
  title?: string;
  url?: string;
}

interface ElectronProbeTabsResult {
  activeTab?: ElectronProbeTab;
  tabs?: ElectronProbeResult["tabs"];
}

interface TruncatedElectronProbeSnapshotText {
  lineCount: number;
  omittedLineCount?: number;
  text?: string;
}

interface ElectronProbeSnapshotResult {
  refSnapshot?: SessionRefSnapshot;
  snapshot?: ElectronProbeSnapshotSummary;
}

function getTrimmedString(value: RuntimeValue): string | undefined {
  return hasRuntimeType(value, "string") ? boundElectronProbeString(value) : undefined;
}

function getOptionalBoolean(value: RuntimeValue): boolean | undefined {
  return hasRuntimeType(value, "boolean") ? value : undefined;
}

function getOptionalNumber(value: RuntimeValue): number | undefined {
  return hasRuntimeType(value, "number") && Number.isFinite(value) ? value : undefined;
}

function countOmitted(total: number, shown: number): number | undefined {
  return total > shown ? total - shown : undefined;
}

function selectFocusedElementPayload(
  data: ElectronProbeCommandData,
): RuntimeRecord<RuntimeValue> | undefined {
  const payload = isRecord(data) && isRecord(data.result) ? data.result : data;
  if (!isRecord(payload)) return undefined;
  return isRecord(payload.focusedElement) ? payload.focusedElement : payload;
}

export function extractElectronFocusedElement(
  data: ElectronProbeCommandData,
): ElectronProbeFocusedElement | undefined {
  const rawFocusedElement = selectFocusedElementPayload(data);
  if (!rawFocusedElement) return undefined;
  const focusedElement: ElectronProbeFocusedElement = {
    ariaLabel: getTrimmedString(rawFocusedElement.ariaLabel),
    id: getTrimmedString(rawFocusedElement.id),
    isContentEditable: getOptionalBoolean(rawFocusedElement.isContentEditable),
    name: getTrimmedString(rawFocusedElement.name),
    placeholder: getTrimmedString(rawFocusedElement.placeholder),
    role: getTrimmedString(rawFocusedElement.role),
    tagName: getTrimmedString(rawFocusedElement.tagName),
    textLength: getOptionalNumber(rawFocusedElement.textLength),
    textPreview: getTrimmedString(rawFocusedElement.textPreview),
    title: getTrimmedString(rawFocusedElement.title),
    type: getTrimmedString(rawFocusedElement.type),
    valueLength: getOptionalNumber(rawFocusedElement.valueLength),
  };
  return Object.values(focusedElement).some((value) => value !== undefined)
    ? focusedElement
    : undefined;
}

function selectRawProbeTabs(data: ElectronProbeCommandData): RuntimeValue[] {
  if (isRecord(data) && isRuntimeArray(data.tabs)) return data.tabs;
  return isRuntimeArray(data) ? data : [];
}

function toElectronProbeTab(tab: RuntimeRecord<RuntimeValue>, index: number): ElectronProbeTab {
  return {
    active: getOptionalBoolean(tab.active),
    index: hasRuntimeType(tab.index, "number") && Number.isInteger(tab.index) ? tab.index : index,
    tabId: getTrimmedString(tab.tabId) ?? getTrimmedString(tab.id),
    title: getTrimmedString(tab.title) ?? getTrimmedString(tab.label),
    type: getTrimmedString(tab.type),
    url: getTrimmedString(tab.url),
  };
}

export function extractElectronProbeTabs(data: ElectronProbeCommandData): ElectronProbeTabsResult {
  const allTabs = selectRawProbeTabs(data).filter(isRecord).map(toElectronProbeTab);
  if (allTabs.length === 0) return {};
  const shown = allTabs.slice(0, ELECTRON_PROBE_MAX_TABS);
  return {
    activeTab: allTabs.find((tab) => tab.active) ?? allTabs[0],
    tabs: {
      omittedCount: countOmitted(allTabs.length, shown.length),
      shown,
      total: allTabs.length,
    },
  };
}

function takeSnapshotLinesWithinBudget(lines: string[]): string[] {
  const shownLines: string[] = [];
  let usedChars = 0;
  for (const line of lines) {
    if (shownLines.length >= ELECTRON_PROBE_MAX_SNAPSHOT_LINES) break;
    const nextLength = usedChars + line.length + (shownLines.length > 0 ? 1 : 0);
    if (nextLength > ELECTRON_PROBE_MAX_SNAPSHOT_CHARS) {
      if (shownLines.length === 0)
        shownLines.push(`${line.slice(0, ELECTRON_PROBE_MAX_SNAPSHOT_CHARS - 3)}...`);
      break;
    }
    shownLines.push(line);
    usedChars = nextLength;
  }
  return shownLines;
}

function truncateElectronProbeSnapshotText(
  snapshotText: string | undefined,
): TruncatedElectronProbeSnapshotText {
  if (!snapshotText) return { lineCount: 0 };
  const lines = snapshotText.split(/\r?\n/);
  const shownLines = takeSnapshotLinesWithinBudget(lines);
  return {
    lineCount: lines.length,
    omittedLineCount: countOmitted(lines.length, shownLines.length),
    text: shownLines.length > 0 ? shownLines.join("\n") : undefined,
  };
}

export function summarizeElectronProbeSnapshot(
  data: ElectronProbeCommandData,
): ElectronProbeSnapshotResult {
  const refSnapshot = extractRefSnapshotFromData(data);
  const rawSnapshotText = isRecord(data) ? getTrimmedString(data.snapshot) : undefined;
  const truncatedText = truncateElectronProbeSnapshotText(rawSnapshotText);
  if (!refSnapshot && !truncatedText.text) return { refSnapshot, snapshot: undefined };
  const refIds = refSnapshot?.refIds ?? [];
  const shownRefIds = refIds.slice(0, ELECTRON_PROBE_MAX_REF_IDS);
  return {
    refSnapshot,
    snapshot: {
      lineCount: truncatedText.lineCount,
      omittedLineCount: truncatedText.omittedLineCount,
      omittedRefCount: countOmitted(refIds.length, shownRefIds.length),
      refCount: refIds.length,
      refIds: shownRefIds,
      text: truncatedText.text,
    },
  };
}
