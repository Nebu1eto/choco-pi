import { parseJsonValue } from "@choco-pi/shared/json";
import { stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

import { isCloseCommand } from "../../command-taxonomy.ts";
import type { ElectronLaunchRecord } from "../../electron/launch.ts";
import { boundElectronProbeString } from "../../electron/cdp.ts";
import { executableExistsOnPath } from "../../executable-path.ts";
import type {
  AgentBrowserSourceLookupAnalysis,
  CompiledAgentBrowserSemanticAction,
} from "../../input-modes/types.ts";
import { isHttpOrHttpsUrl } from "../../input-modes/job.ts";
import type { AgentBrowserNextAction } from "../../results/contracts.ts";
import { formatSessionArtifactRetentionSummary } from "../../results/artifact-manifest.ts";
import { buildNextToolAction, withOptionalSessionArgs } from "../../results/next-actions.ts";
import {
  buildVisibleRefFallbackDiagnosticFromSnapshot,
  getVisibleRefFallbackTarget,
  type VisibleRefFallbackDiagnostic,
} from "../../results/selector-recovery.ts";
import {
  extractRefSnapshotFromData,
  isAboutBlankUrl,
  normalizeComparableUrl,
  type SessionRefSnapshot,
  type SessionTabTarget,
} from "../../session-page-state.ts";
import { redactSensitiveText, type CommandInfo } from "../../runtime.ts";
import {
  hasRuntimeType,
  isRecord,
  isRuntimeArray,
  type RuntimeRecord,
  type RuntimeValue,
} from "../../parsing.ts";
import {
  getManagedSessionStateAccessValidationError,
  isFileUrl,
} from "../../managed-session-state-policy.ts";
import {
  extractBatchResultCommand,
  extractNavigationSummaryFromData,
  extractStringResultField,
  findElectronLaunchRecordForSession,
  runSessionCommandData,
} from "./session-state.ts";
import type {
  ArtifactCleanupGuidance,
  ComboboxFocusDiagnostic,
  ElectronBroadGetTextScopeDiagnostic,
  ElectronHandoffSummary,
  ElectronManagedSessionTarget,
  FillVerificationDiagnostic,
  NavigationSummary,
  OverlayBlockerCandidate,
  OverlayBlockerDiagnostic,
  QaAttachedPreconditionFailure,
  QaAttachedTarget,
  RecordingDependencyWarning,
  ScrollNoopDiagnostic,
  ScrollPositionSnapshot,
  SelectorTextVisibilityDiagnostic,
} from "./types.ts";
import type { SessionArtifactManifest } from "../../results/contracts.ts";

const ELECTRON_FILL_VERIFICATION_TIMEOUT_MS = 2_000;
type BrowserDiagnosticData = Awaited<ReturnType<typeof runSessionCommandData>>;

interface FillInvocation {
  expected: string;
  refId?: string;
  selector: string;
}

export function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function collectNavigationSummary(options: {
  cwd: string;
  namespace?: string;
  priorTarget?: SessionTabTarget;
  sessionName?: string;
  signal?: AbortSignal;
}): Promise<NavigationSummary | undefined> {
  const url = extractStringResultField(
    await runSessionCommandData({
      args: ["get", "url"],
      cwd: options.cwd,
      namespace: options.namespace,
      sessionName: options.sessionName,
      signal: options.signal,
    }),
    "url",
  );
  if (!url || !/^[a-z][a-z0-9+.-]*:/i.test(url)) return undefined;
  if (isFileUrl(url) || isAboutBlankUrl(url)) return { url };
  if (
    options.priorTarget?.title &&
    normalizeComparableUrl(options.priorTarget.url) === normalizeComparableUrl(url)
  ) {
    return { title: options.priorTarget.title, url };
  }
  const title = extractStringResultField(
    await runSessionCommandData({
      args: ["get", "title"],
      cwd: options.cwd,
      namespace: options.namespace,
      sessionName: options.sessionName,
      signal: options.signal,
    }),
    "title",
  );
  return { title, url };
}

type ScrollViewportSnapshot = Omit<ScrollPositionSnapshot, "containerCount" | "containers">;

const SCROLL_CONTAINER_ID_PATTERN = /^\d+:[a-z][a-z0-9-]*(?:\[role=[a-z-]+\])?$/i;

function readRuntimeNumber(value: RuntimeValue): number | undefined {
  return hasRuntimeType(value, "number") ? value : undefined;
}

function readRuntimeString(value: RuntimeValue): string | undefined {
  return hasRuntimeType(value, "string") ? value : undefined;
}

function readEvalResultRecord(
  data: BrowserDiagnosticData,
): RuntimeRecord<RuntimeValue> | undefined {
  const result = isRecord(data) && isRecord(data.result) ? data.result : data;
  return isRecord(result) ? result : undefined;
}

function readScrollViewport(
  result: RuntimeRecord<RuntimeValue>,
): ScrollViewportSnapshot | undefined {
  const scrollX = readRuntimeNumber(result.scrollX);
  const scrollY = readRuntimeNumber(result.scrollY);
  const innerHeight = readRuntimeNumber(result.innerHeight);
  const innerWidth = readRuntimeNumber(result.innerWidth);
  const scrollHeight = readRuntimeNumber(result.scrollHeight);
  const scrollWidth = readRuntimeNumber(result.scrollWidth);
  if (
    scrollX === undefined ||
    scrollY === undefined ||
    innerHeight === undefined ||
    innerWidth === undefined ||
    scrollHeight === undefined ||
    scrollWidth === undefined
  )
    return undefined;
  return { innerHeight, innerWidth, scrollHeight, scrollWidth, scrollX, scrollY };
}

function readScrollContainer(
  entry: RuntimeValue,
  index: number,
): ScrollPositionSnapshot["containers"] {
  if (!isRecord(entry)) return [];
  const rawId = readRuntimeString(entry.id);
  const id = rawId && SCROLL_CONTAINER_ID_PATTERN.test(rawId) ? rawId : `sample-${index}`;
  const scrollTop = readRuntimeNumber(entry.scrollTop);
  const scrollLeft = readRuntimeNumber(entry.scrollLeft);
  return scrollTop !== undefined && scrollLeft !== undefined ? [{ id, scrollLeft, scrollTop }] : [];
}

function extractScrollPositionSnapshot(
  data: BrowserDiagnosticData,
): ScrollPositionSnapshot | undefined {
  const result = readEvalResultRecord(data);
  if (!result) return undefined;
  const viewport = readScrollViewport(result);
  if (!viewport) return undefined;
  const containers = isRuntimeArray(result.containers)
    ? result.containers.flatMap(readScrollContainer)
    : [];
  return {
    containerCount: readRuntimeNumber(result.containerCount) ?? containers.length,
    containers,
    ...viewport,
  };
}

const SCROLL_POSITION_EVAL = `(() => {
  const viewport = {
    scrollX: window.scrollX,
    scrollY: window.scrollY,
    innerHeight: window.innerHeight,
    innerWidth: window.innerWidth,
    scrollHeight: Math.max(document.documentElement?.scrollHeight || 0, document.body?.scrollHeight || 0),
    scrollWidth: Math.max(document.documentElement?.scrollWidth || 0, document.body?.scrollWidth || 0),
  };
  const describe = (element, index) => {
    const role = element.getAttribute("role") || "";
    const id = element.tagName.toLowerCase();
    return { id: String(index) + ":" + id + (role ? "[role=" + role + "]" : ""), scrollTop: element.scrollTop, scrollLeft: element.scrollLeft, area: element.clientWidth * element.clientHeight };
  };
  const containers = Array.from(document.querySelectorAll("body *"))
    .filter((element) => element instanceof HTMLElement && (element.scrollHeight > element.clientHeight + 1 || element.scrollWidth > element.clientWidth + 1))
    .map(describe)
    .sort((left, right) => right.area - left.area)
    .slice(0, 10)
    .map(({ area, ...entry }) => entry);
  return { ...viewport, containerCount: containers.length, containers };
})()`;

export async function collectScrollPositionSnapshot(options: {
  cwd: string;
  namespace?: string;
  sessionName?: string;
  signal?: AbortSignal;
}): Promise<ScrollPositionSnapshot | undefined> {
  return extractScrollPositionSnapshot(
    await runSessionCommandData({
      args: ["eval", "--stdin"],
      cwd: options.cwd,
      namespace: options.namespace,
      sessionName: options.sessionName,
      signal: options.signal,
      stdin: SCROLL_POSITION_EVAL,
    }),
  );
}

function sameScrollPositionSnapshot(
  left: ScrollPositionSnapshot,
  right: ScrollPositionSnapshot,
): boolean {
  return (
    left.scrollX === right.scrollX &&
    left.scrollY === right.scrollY &&
    left.scrollHeight === right.scrollHeight &&
    left.scrollWidth === right.scrollWidth &&
    left.containers.length === right.containers.length &&
    left.containers.every((container, index) => {
      const other = right.containers[index];
      return (
        other?.id === container.id &&
        other.scrollTop === container.scrollTop &&
        other.scrollLeft === container.scrollLeft
      );
    })
  );
}

export function buildScrollNoopDiagnostic(
  before: ScrollPositionSnapshot | undefined,
  after: ScrollPositionSnapshot | undefined,
): ScrollNoopDiagnostic | undefined {
  if (!before || !after || !sameScrollPositionSnapshot(before, after)) return undefined;
  return {
    after,
    before,
    message:
      "Scroll reported success, but the viewport and sampled scrollable containers did not change position.",
    reason: "no-observed-scroll-position-change",
    recommendations: [
      "Run snapshot -i or screenshot to confirm what is visible before choosing the next action.",
      "On dashboards and panes with nested scrolling, use scrollintoview <@ref> for a visible target or target the actual scrollable region instead of repeating page scrolls.",
    ],
  };
}

export function buildScrollNoopNextActions(
  sessionName: string | undefined,
): AgentBrowserNextAction[] {
  return [
    {
      id: "inspect-after-noop-scroll",
      params: { args: withOptionalSessionArgs(sessionName, ["snapshot", "-i"]) },
      reason:
        "Refresh interactive refs and inspect whether the intended target is inside a nested scroll container.",
      safety: "Do not assume repeated page scrolls will move dashboard panels or nested panes.",
      tool: "agent_browser",
    },
    {
      id: "verify-noop-scroll-visually",
      params: { args: withOptionalSessionArgs(sessionName, ["screenshot"]) },
      reason:
        "Capture the current viewport to verify whether the scroll actually changed visible content.",
      safety: "Use screenshot evidence before concluding a dense dashboard did or did not move.",
      tool: "agent_browser",
    },
  ];
}

export function formatScrollNoopDiagnosticText(
  diagnostic: ScrollNoopDiagnostic | undefined,
): string | undefined {
  if (!diagnostic) return undefined;
  return [
    "Scroll diagnostic: no observed scroll movement.",
    `Reason: ${diagnostic.message}`,
    `Sampled scrollable containers: ${diagnostic.after.containers.length}/${diagnostic.after.containerCount}.`,
    ...diagnostic.recommendations.map((recommendation) => `- ${recommendation}`),
  ].join("\n");
}

const COMBOBOX_FOCUS_EVAL = `(() => {
  const isVisible = (element) => {
    if (!(element instanceof HTMLElement)) return false;
    const style = window.getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
    return element.getClientRects().length > 0;
  };
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const role = active?.getAttribute("role") || undefined;
  const hasPopup = active?.getAttribute("aria-haspopup") || undefined;
  const expanded = active?.getAttribute("aria-expanded") || undefined;
  const tagName = active?.tagName.toLowerCase();
  const name = (active?.getAttribute("aria-label") || active?.getAttribute("placeholder") || active?.getAttribute("title") || active?.textContent || "").trim().slice(0, 80) || undefined;
  const visibleListboxCount = Array.from(document.querySelectorAll('[role="listbox"], [role="menu"]')).filter(isVisible).length;
  const visibleOptionCount = Array.from(document.querySelectorAll('[role="option"], option, [role="menuitem"]')).filter(isVisible).length;
  const comboboxLike = role === "combobox" || hasPopup === "listbox" || hasPopup === "menu" || tagName === "select" || active?.getAttribute("aria-autocomplete") !== null;
  return { activeElement: active ? { expanded, hasPopup, name, role, tagName } : undefined, comboboxLike, visibleListboxCount, visibleOptionCount };
})()`;

function readComboboxActiveElement(
  activeElement: RuntimeRecord<RuntimeValue>,
  expanded: "false" | "true",
): ComboboxFocusDiagnostic["activeElement"] {
  const name = readRuntimeString(activeElement.name);
  return {
    expanded,
    hasPopup: readRuntimeString(activeElement.hasPopup),
    name: name === undefined ? undefined : redactSensitiveText(name),
    role: readRuntimeString(activeElement.role),
    tagName: readRuntimeString(activeElement.tagName),
  };
}

function extractComboboxFocusDiagnostic(
  data: BrowserDiagnosticData,
): ComboboxFocusDiagnostic | undefined {
  const result = readEvalResultRecord(data);
  if (result?.comboboxLike !== true || !isRecord(result.activeElement)) return undefined;
  const visibleListboxCount = readRuntimeNumber(result.visibleListboxCount) ?? 0;
  const visibleOptionCount = readRuntimeNumber(result.visibleOptionCount) ?? 0;
  const expanded = result.activeElement.expanded;
  if (
    (expanded !== "false" && expanded !== "true") ||
    visibleListboxCount > 0 ||
    visibleOptionCount > 0
  )
    return undefined;
  return {
    activeElement: readComboboxActiveElement(result.activeElement, expanded),
    message:
      "A combobox-like control is focused, but no listbox or option elements are visibly open.",
    reason: "focused-combobox-without-visible-options",
    recommendations: [
      "Run snapshot -i to inspect whether options appeared under a different role or portal.",
      "Try ArrowDown or Enter to open the option list before selecting, or use select/visible option refs when available.",
    ],
    visibleListboxCount,
    visibleOptionCount,
  };
}

function isComboboxFocusDiagnosticCommand(
  command: string | undefined,
  commandTokens: string[],
): boolean {
  const explicitlyTargetsCombobox = commandTokens.some((token) =>
    /^(?:combobox|listbox)$/i.test(token),
  );
  if (!explicitlyTargetsCombobox) return false;
  if (command === "click" || command === "fill") return true;
  return command === "find" && commandTokens.some((token) => ["click", "fill"].includes(token));
}

function getCompiledSemanticActionRoleValue(
  compiled: CompiledAgentBrowserSemanticAction,
): string | undefined {
  if (compiled.locator !== "role") return undefined;
  const findIndex = compiled.args.indexOf("find");
  if (findIndex < 0 || compiled.args[findIndex + 1] !== "role") return undefined;
  return compiled.args[findIndex + 2];
}

function isComboboxFocusDiagnosticSemanticAction(
  compiled: CompiledAgentBrowserSemanticAction | undefined,
): boolean {
  if (!compiled || !["click", "fill"].includes(compiled.action)) return false;
  return /^(?:combobox|listbox)$/i.test(getCompiledSemanticActionRoleValue(compiled) ?? "");
}

export async function collectComboboxFocusDiagnostic(options: {
  command?: string;
  commandTokens: string[];
  cwd: string;
  namespace?: string;
  semanticAction?: CompiledAgentBrowserSemanticAction;
  sessionName?: string;
  signal?: AbortSignal;
}): Promise<ComboboxFocusDiagnostic | undefined> {
  if (
    !isComboboxFocusDiagnosticCommand(options.command, options.commandTokens) &&
    !isComboboxFocusDiagnosticSemanticAction(options.semanticAction)
  )
    return undefined;
  return extractComboboxFocusDiagnostic(
    await runSessionCommandData({
      args: ["eval", "--stdin"],
      cwd: options.cwd,
      namespace: options.namespace,
      sessionName: options.sessionName,
      signal: options.signal,
      stdin: COMBOBOX_FOCUS_EVAL,
    }),
  );
}

export function buildComboboxFocusNextActions(
  sessionName: string | undefined,
): AgentBrowserNextAction[] {
  return [
    {
      id: "inspect-focused-combobox",
      params: { args: withOptionalSessionArgs(sessionName, ["snapshot", "-i"]) },
      reason: "Inspect the focused combobox and any portal/listbox refs before choosing an option.",
      safety:
        "Prefer visible option refs or select when a native/selectable option list is exposed.",
      tool: "agent_browser",
    },
    {
      id: "try-open-combobox-with-arrow",
      params: { args: withOptionalSessionArgs(sessionName, ["press", "ArrowDown"]) },
      reason: "Many searchable comboboxes open their option list with ArrowDown after focus.",
      safety:
        "Use only when the focused combobox is still the intended control, then re-snapshot before selecting.",
      tool: "agent_browser",
    },
    {
      id: "try-open-combobox-with-enter",
      params: { args: withOptionalSessionArgs(sessionName, ["press", "Enter"]) },
      reason: "Some comboboxes open or confirm their option list with Enter after focus.",
      safety:
        "Enter may select a highlighted/default option; prefer ArrowDown first unless Enter is the app's expected opener.",
      tool: "agent_browser",
    },
  ];
}

export function formatComboboxFocusDiagnosticText(
  diagnostic: ComboboxFocusDiagnostic | undefined,
): string | undefined {
  if (!diagnostic) return undefined;
  const label = diagnostic.activeElement.name ? ` (${diagnostic.activeElement.name})` : "";
  return [
    `Combobox diagnostic: focused combobox did not expose visible options${label}.`,
    `Reason: ${diagnostic.message}`,
    ...diagnostic.recommendations.map((recommendation) => `- ${recommendation}`),
  ].join("\n");
}

function getRecordStartLikeCommand(
  command: string | undefined,
  commandTokens: string[],
): RecordingDependencyWarning["command"] | undefined {
  if (command !== "record") return undefined;
  const subcommand = commandTokens[1]?.toLowerCase();
  if (subcommand === "start") return "record start";
  if (subcommand === "restart") return "record restart";
  return undefined;
}

export async function collectRecordingDependencyWarning(options: {
  command: string | undefined;
  commandTokens: string[];
  succeeded: boolean;
}): Promise<RecordingDependencyWarning | undefined> {
  if (!options.succeeded) return undefined;
  const recordCommand = getRecordStartLikeCommand(options.command, options.commandTokens);
  if (!recordCommand) return undefined;
  if (await executableExistsOnPath("ffmpeg")) return undefined;
  return {
    command: recordCommand,
    dependency: "ffmpeg",
    message: `${recordCommand} can begin recording, but record stop needs ffmpeg on PATH to encode the WebM output.`,
    reason: "ffmpeg-missing-for-recording",
    recommendations: [
      "Install ffmpeg before relying on this recording workflow; on macOS with Homebrew, brew install ffmpeg or brew install ffmpeg-full.",
      "If ffmpeg was just installed, restart pi or ensure the PATH visible to pi includes the ffmpeg binary before running record stop.",
    ],
  };
}

export function formatRecordingDependencyWarningText(
  warning: RecordingDependencyWarning | undefined,
): string | undefined {
  if (!warning) return undefined;
  return [
    "Recording dependency warning: ffmpeg not found on PATH.",
    `Reason: ${warning.message}`,
    ...warning.recommendations.map((recommendation) => `- ${recommendation}`),
  ].join("\n");
}

function getSnapshotRefRecord(
  data: BrowserDiagnosticData,
): RuntimeRecord<RuntimeValue> | undefined {
  return isRecord(data) && isRecord(data.refs) ? data.refs : undefined;
}

const OVERLAY_CLOSE_NAME_PATTERN =
  /(?:\b(?:close|dismiss|no thanks|not now|maybe later|hide|skip|continue without|x)\b|^\s*×\s*$)/i;
const OVERLAY_CONTEXT_ROLES = new Set(["alertdialog", "dialog"]);
const OVERLAY_ACTION_ROLES = new Set(["button", "link", "menuitem"]);
const OVERLAY_BLOCKER_CANDIDATE_LIMIT = 3;

function getOverlayBlockerCandidates(
  snapshotData: BrowserDiagnosticData,
): OverlayBlockerCandidate[] {
  const refs = getSnapshotRefRecord(snapshotData);
  if (!refs) return [];
  const hasOverlayContext = Object.values(refs).some(
    (entry) =>
      isRecord(entry) &&
      OVERLAY_CONTEXT_ROLES.has(
        (hasRuntimeType(entry.role, "string") ? entry.role : "").toLowerCase(),
      ),
  );
  if (!hasOverlayContext) return [];
  const candidates: OverlayBlockerCandidate[] = [];
  for (const [ref, entry] of Object.entries(refs)) {
    if (!/^e\d+$/.test(ref) || !isRecord(entry)) continue;
    const role = hasRuntimeType(entry.role, "string") ? entry.role : undefined;
    const name = hasRuntimeType(entry.name, "string") ? entry.name : undefined;
    if (
      !role ||
      !OVERLAY_ACTION_ROLES.has(role.toLowerCase()) ||
      !name ||
      !OVERLAY_CLOSE_NAME_PATTERN.test(name)
    )
      continue;
    candidates.push({
      args: ["click", `@${ref}`],
      name,
      reason: `Visible ${role} ${JSON.stringify(name)} appears in a snapshot that also contains overlay/banner/dialog context.`,
      ref: `@${ref}`,
      role,
    });
    if (candidates.length >= OVERLAY_BLOCKER_CANDIDATE_LIMIT) break;
  }
  return candidates;
}

export function formatOverlayBlockerText(diagnostic: OverlayBlockerDiagnostic): string {
  return [
    "Possible overlay blockers:",
    ...diagnostic.candidates.map(
      (candidate) =>
        `- ${candidate.ref}${candidate.role ? ` ${candidate.role}` : ""}${candidate.name ? ` ${JSON.stringify(candidate.name)}` : ""}: ${candidate.reason}`,
    ),
  ].join("\n");
}

export function buildOverlayBlockerNextActions(options: {
  diagnostic: OverlayBlockerDiagnostic;
  sessionName?: string;
}): AgentBrowserNextAction[] {
  return [
    {
      id: "inspect-overlay-state",
      params: { args: withOptionalSessionArgs(options.sessionName, ["snapshot", "-i"]) },
      reason:
        "Refresh interactive refs and inspect whether an overlay, banner, modal, or dialog is blocking the intended click.",
      safety: "Read-only inspection; use current refs from this snapshot before interacting.",
      tool: "agent_browser",
    },
    ...options.diagnostic.candidates.map((candidate, index) => ({
      id: `try-overlay-blocker-candidate-${index + 1}`,
      params: { args: withOptionalSessionArgs(options.sessionName, candidate.args) },
      reason: candidate.reason,
      safety:
        "Only click this if the candidate is clearly a close/dismiss control for an overlay that blocks the intended workflow.",
      tool: "agent_browser" as const,
    })),
  ];
}

export function collectSnapshotOverlayBlockerDiagnostic(
  data: BrowserDiagnosticData,
): OverlayBlockerDiagnostic | undefined {
  const candidates = getOverlayBlockerCandidates(data);
  const snapshot = extractRefSnapshotFromData(data);
  if (candidates.length === 0 || !snapshot) return undefined;
  return {
    candidates,
    snapshot,
    summary:
      "Snapshot contains dialog/modal context plus likely close or dismiss controls; treat covered controls as potentially obstructed until the overlay state is resolved.",
  };
}

export async function collectOverlayBlockerDiagnostic(options: {
  command?: string;
  cwd: string;
  data: BrowserDiagnosticData;
  namespace?: string;
  navigationSummary?: NavigationSummary;
  priorTarget?: SessionTabTarget;
  sessionName?: string;
  signal?: AbortSignal;
}): Promise<OverlayBlockerDiagnostic | undefined> {
  if (
    options.command !== "click" ||
    !isRecord(options.data) ||
    !hasRuntimeType(options.data.clicked, "string")
  )
    return undefined;
  if (!options.data.clicked.startsWith("@") && !options.data.clicked.startsWith("ref="))
    return undefined;
  const priorUrl = normalizeComparableUrl(options.priorTarget?.url);
  const currentUrl = normalizeComparableUrl(options.navigationSummary?.url);
  if (!priorUrl || !currentUrl || currentUrl !== priorUrl) return undefined;
  const snapshotData = await runSessionCommandData({
    args: ["snapshot", "-i"],
    cwd: options.cwd,
    namespace: options.namespace,
    sessionName: options.sessionName,
    signal: options.signal,
  });
  const diagnostic = collectSnapshotOverlayBlockerDiagnostic(snapshotData);
  if (!diagnostic) return undefined;
  return {
    ...diagnostic,
    summary: `Click completed but the page stayed on ${currentUrl}; a fresh snapshot contains likely overlay close/dismiss controls.`,
  };
}

const SELECTOR_TEXT_VISIBILITY_CANDIDATE_LIMIT = 8;

function buildVisibleTextProbeScript(selector: string): string {
  return `(() => {\n  const selector = ${JSON.stringify(selector)};\n  const isVisible = (element) => {\n    const style = window.getComputedStyle(element);\n    if (!style || style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || Number(style.opacity) === 0) return false;\n    return Array.from(element.getClientRects()).some((rect) => rect.width > 0 && rect.height > 0);\n  };\n  let matches = [];\n  try {\n    matches = Array.from(document.querySelectorAll(selector));\n  } catch (error) {\n    return JSON.stringify({ selector, error: error instanceof Error ? error.message : String(error) });\n  }\n  const visible = matches.filter(isVisible);\n  const trim = (value) => typeof value === 'string' ? value.trim().replace(/\\s+/g, ' ').slice(0, 200) : undefined;\n  const describeCandidate = (element) => {\n    const index = matches.indexOf(element);\n    const role = element.getAttribute('role');\n    const candidate = { index, tagName: element.tagName.toLowerCase(), textPreview: trim(element.textContent) };\n    if (role) candidate.role = role;\n    return candidate;\n  };\n  const visibleCandidates = visible.slice(0, ${SELECTOR_TEXT_VISIBILITY_CANDIDATE_LIMIT}).map(describeCandidate);\n  return JSON.stringify({ selector, matchCount: matches.length, visibleCount: visible.length, firstMatchVisible: matches[0] ? isVisible(matches[0]) : undefined, firstTextPreview: trim(matches[0]?.textContent), firstVisibleTextPreview: trim(visible[0]?.textContent), visibleCandidates });\n})()`;
}

function parseSelectorTextVisibilityCandidates(
  value: RuntimeValue,
): SelectorTextVisibilityDiagnostic["visibleCandidates"] {
  if (!isRuntimeArray(value)) return undefined;
  const candidates = value.flatMap(
    (entry): NonNullable<SelectorTextVisibilityDiagnostic["visibleCandidates"]> => {
      if (
        !isRecord(entry) ||
        !hasRuntimeType(entry.index, "number") ||
        !hasRuntimeType(entry.tagName, "string")
      )
        return [];
      const role =
        hasRuntimeType(entry.role, "string") && entry.role.length > 0 ? entry.role : undefined;
      const textPreview =
        hasRuntimeType(entry.textPreview, "string") && entry.textPreview.length > 0
          ? redactSensitiveText(entry.textPreview)
          : undefined;
      const candidate: NonNullable<SelectorTextVisibilityDiagnostic["visibleCandidates"]>[number] =
        { index: entry.index, tagName: entry.tagName };
      if (role) candidate.role = role;
      if (textPreview) candidate.textPreview = textPreview;
      return [candidate];
    },
  );
  return candidates.length > 0 ? candidates : undefined;
}

function parseSelectorTextVisibilityProbe(
  data: BrowserDiagnosticData,
  selector: string,
): Omit<SelectorTextVisibilityDiagnostic, "summary"> | undefined {
  const result = extractStringResultField(data, "result");
  if (!result) return undefined;
  let parsed: RuntimeValue;
  try {
    parsed = parseJsonValue(result);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || hasRuntimeType(parsed.error, "string")) return undefined;
  const matchCount = hasRuntimeType(parsed.matchCount, "number") ? parsed.matchCount : undefined;
  const visibleCount = hasRuntimeType(parsed.visibleCount, "number")
    ? parsed.visibleCount
    : undefined;
  if (matchCount === undefined || visibleCount === undefined) return undefined;
  return {
    firstMatchVisible: hasRuntimeType(parsed.firstMatchVisible, "boolean")
      ? parsed.firstMatchVisible
      : undefined,
    firstVisibleTextPreview:
      hasRuntimeType(parsed.firstVisibleTextPreview, "string") &&
      parsed.firstVisibleTextPreview.length > 0
        ? redactSensitiveText(parsed.firstVisibleTextPreview)
        : undefined,
    matchCount,
    selector,
    visibleCandidates: parseSelectorTextVisibilityCandidates(parsed.visibleCandidates),
    visibleCount,
  };
}

function selectorMayExposeSensitiveLiteral(selector: string): boolean {
  return (
    redactSensitiveText(selector) !== selector ||
    /\[[^\]]*[~|^$*]?=\s*(?:"[^"]*"|'[^']*'|[^\]\s]+)\s*(?:[is]\s*)?\]/.test(selector)
  );
}

async function collectSelectorTextVisibilityDiagnosticForSelector(options: {
  cwd: string;
  namespace?: string;
  selector: string | undefined;
  sessionName?: string;
  signal?: AbortSignal;
}): Promise<SelectorTextVisibilityDiagnostic | undefined> {
  const { selector } = options;
  if (
    !selector ||
    /^@e\d+$/.test(selector) ||
    /^#[A-Za-z_][\w-]*$/.test(selector) ||
    selectorMayExposeSensitiveLiteral(selector)
  )
    return undefined;
  const probe = await runSessionCommandData({
    args: ["eval", "--stdin"],
    cwd: options.cwd,
    namespace: options.namespace,
    sessionName: options.sessionName,
    signal: options.signal,
    stdin: buildVisibleTextProbeScript(selector),
  });
  const parsed = parseSelectorTextVisibilityProbe(probe, selector);
  if (!parsed || (parsed.matchCount <= 1 && parsed.firstMatchVisible !== false)) return undefined;
  if (parsed.visibleCount === 0) return undefined;
  const visibleMatchNoun = `visible match${parsed.visibleCount === 1 ? "" : "es"}`;
  const visibleMatchVerb = parsed.visibleCount === 1 ? "exists" : "exist";
  const summary =
    parsed.firstMatchVisible === false
      ? `Selector ${JSON.stringify(selector)} matched ${parsed.matchCount} elements; the first match is hidden while ${parsed.visibleCount} ${visibleMatchNoun} ${visibleMatchVerb}.`
      : `Selector ${JSON.stringify(selector)} matched ${parsed.matchCount} elements; get text reads the first upstream match, which may not be the intended visible tab/panel.`;
  return { ...parsed, summary };
}

function getBatchGetTextSelectors(data: BrowserDiagnosticData): string[] {
  if (!isRuntimeArray(data)) return [];
  return data.flatMap((item) => {
    if (!isRecord(item) || item.success === false) return [];
    const [command, subcommand, selector] = extractBatchResultCommand(item);
    return command === "get" && subcommand === "text" && selector ? [selector] : [];
  });
}

function getSuccessfulGetTextSelectors(options: {
  commandInfo: CommandInfo;
  commandTokens: string[];
  data: BrowserDiagnosticData;
}): string[] {
  const { command, subcommand } = options.commandInfo;
  if (command === "get" && subcommand === "text")
    return [options.commandTokens[2]].filter(
      (selector): selector is string => selector !== undefined && selector.length > 0,
    );
  return command === "batch" ? getBatchGetTextSelectors(options.data) : [];
}

export async function collectSelectorTextVisibilityDiagnostics(options: {
  commandInfo: CommandInfo;
  commandTokens: string[];
  cwd: string;
  data: BrowserDiagnosticData;
  namespace?: string;
  sessionName?: string;
  signal?: AbortSignal;
}): Promise<SelectorTextVisibilityDiagnostic[]> {
  const selectors = getSuccessfulGetTextSelectors(options);
  const diagnostics: SelectorTextVisibilityDiagnostic[] = [];
  for (const selector of selectors) {
    const diagnostic = await collectSelectorTextVisibilityDiagnosticForSelector({
      cwd: options.cwd,
      namespace: options.namespace,
      selector,
      sessionName: options.sessionName,
      signal: options.signal,
    });
    if (diagnostic) diagnostics.push(diagnostic);
  }
  return diagnostics.sort(
    (left, right) =>
      Number(right.firstMatchVisible === false) - Number(left.firstMatchVisible === false),
  );
}

export function formatSelectorTextVisibilityText(
  diagnostics: SelectorTextVisibilityDiagnostic[],
): string | undefined {
  if (diagnostics.length === 0) return undefined;
  return diagnostics
    .flatMap((diagnostic, index) => {
      const actionId =
        index === 0
          ? "inspect-visible-text-candidates"
          : `inspect-visible-text-candidates-${index + 1}`;
      const lines = [`Selector text visibility warning: ${diagnostic.summary}`];
      if (diagnostic.firstVisibleTextPreview)
        lines.push(
          `First visible text preview: ${JSON.stringify(diagnostic.firstVisibleTextPreview)}`,
        );
      if (diagnostic.visibleCandidates && diagnostic.visibleCandidates.length > 0) {
        lines.push(
          `Visible candidates (${diagnostic.visibleCandidates.length} shown, querySelectorAll index):`,
        );
        for (const candidate of diagnostic.visibleCandidates) {
          const rolePart = candidate.role ? ` role=${candidate.role}` : "";
          const previewPart = candidate.textPreview
            ? `: ${JSON.stringify(candidate.textPreview)}`
            : "";
          lines.push(`- [${candidate.index}] ${candidate.tagName}${rolePart}${previewPart}`);
        }
      }
      lines.push(
        `Next action: use details.nextActions ${actionId} before trusting this selector text.`,
      );
      return lines;
    })
    .join("\n");
}

export function buildSelectorTextVisibilityNextActions(options: {
  diagnostics: SelectorTextVisibilityDiagnostic[];
  sessionName?: string;
}): AgentBrowserNextAction[] {
  return options.diagnostics.map((diagnostic, index) => ({
    id:
      index === 0
        ? "inspect-visible-text-candidates"
        : `inspect-visible-text-candidates-${index + 1}`,
    params: {
      args: withOptionalSessionArgs(options.sessionName, ["eval", "--stdin"]),
      stdin: buildVisibleTextProbeScript(diagnostic.selector),
    },
    reason:
      "Inspect selector match count and visible text before trusting get text on tabbed or hidden DOM content.",
    safety:
      "Read-only DOM inspection; use a more specific visible selector or current @ref before acting on hidden-tab text.",
    tool: "agent_browser" as const,
  }));
}

function normalizeSelectorForScopeHeuristic(selector: string): string {
  return selector.trim().replace(/\s+/g, " ").toLowerCase();
}

function isBroadGetTextSelector(selector: string | undefined): selector is string {
  if (!selector || /^@e\d+$/.test(selector) || selectorMayExposeSensitiveLiteral(selector))
    return false;
  const normalized = normalizeSelectorForScopeHeuristic(selector);
  return (
    normalized === "body" ||
    normalized === "html" ||
    normalized === ":root" ||
    normalized === "*" ||
    normalized === "main" ||
    normalized === "div" ||
    normalized === "section" ||
    normalized === "article" ||
    /^\[role=(?:"application"|'application'|application)\]$/i.test(normalized)
  );
}

function getElectronTextScopeContext(options: {
  currentTarget?: SessionTabTarget;
  electronLaunchRecords: Map<string, ElectronLaunchRecord>;
  namespace?: string;
  priorTarget?: SessionTabTarget;
  sessionName?: string;
}): ElectronBroadGetTextScopeDiagnostic["electronContext"] | undefined {
  const record = findElectronLaunchRecordForSession(
    options.sessionName,
    options.electronLaunchRecords,
    options.namespace,
  );
  if (!record) return undefined;
  const url = options.currentTarget?.url ?? options.priorTarget?.url;
  return { launchId: record.launchId, sessionName: record.sessionName ?? options.sessionName, url };
}

export function getSourceLookupElectronContext(options: {
  currentTarget?: SessionTabTarget;
  electronLaunchRecords: Map<string, ElectronLaunchRecord>;
  namespace?: string;
  priorTarget?: SessionTabTarget;
  sessionName?: string;
}): AgentBrowserSourceLookupAnalysis["electronContext"] | undefined {
  const record = findElectronLaunchRecordForSession(
    options.sessionName,
    options.electronLaunchRecords,
    options.namespace,
  );
  if (!record) return undefined;
  const url = options.currentTarget?.url ?? options.priorTarget?.url;
  return {
    appName: record.appName,
    appPath: record.appPath,
    executablePath: record.executablePath,
    launchId: record.launchId,
    sessionName: record.sessionName ?? options.sessionName,
    url,
  };
}

export function buildSourceLookupElectronNextActions(
  sourceLookup: AgentBrowserSourceLookupAnalysis | undefined,
): AgentBrowserNextAction[] {
  if (sourceLookup?.status !== "no-candidates" || !sourceLookup.electronContext) return [];
  const actions: AgentBrowserNextAction[] = [];
  const { launchId, sessionName } = sourceLookup.electronContext;
  if (sessionName)
    actions.push({
      id: "snapshot-electron-session",
      params: { args: withOptionalSessionArgs(sessionName, ["snapshot", "-i"]) },
      reason:
        "Refresh interactive refs in the attached Electron session before retrying source lookup with a narrower target.",
      safety: "Read-only snapshot; no app mutation.",
      tool: "agent_browser",
    });
  if (launchId)
    actions.push({
      id: "probe-electron-launch",
      params: { electron: { action: "probe", launch_id: launchId } },
      reason:
        "Collect bounded wrapper/session context for the packaged Electron launch after source_lookup found no candidates.",
      safety: "Read-only probe of title, URL, focus, tabs, and compact snapshot metadata.",
      tool: "agent_browser",
    });
  if (sessionName)
    actions.push({
      id: "list-electron-tabs",
      params: { args: withOptionalSessionArgs(sessionName, ["tab", "list"]) },
      reason: "Check current Electron tabs/targets before choosing a narrower selector or @ref.",
      safety: "Read-only tab listing.",
      tool: "agent_browser",
    });
  return actions;
}

export function collectElectronBroadGetTextScopeDiagnostics(options: {
  commandInfo: CommandInfo;
  commandTokens: string[];
  currentTarget?: SessionTabTarget;
  data: BrowserDiagnosticData;
  electronLaunchRecords: Map<string, ElectronLaunchRecord>;
  namespace?: string;
  priorTarget?: SessionTabTarget;
  sessionName?: string;
}): ElectronBroadGetTextScopeDiagnostic[] {
  const electronContext = getElectronTextScopeContext(options);
  if (!electronContext) return [];
  return getSuccessfulGetTextSelectors(options)
    .filter(isBroadGetTextSelector)
    .map((selector) => ({
      electronContext,
      selector,
      summary: `Broad Electron get text selector warning: selector ${JSON.stringify(selector)} may read the entire app shell; prefer snapshot -i and a current @ref or a narrower panel selector.`,
    }));
}

export function formatElectronBroadGetTextScopeText(
  diagnostics: ElectronBroadGetTextScopeDiagnostic[],
): string | undefined {
  return diagnostics.length > 0
    ? diagnostics.map((diagnostic) => diagnostic.summary).join("\n")
    : undefined;
}

export function buildElectronBroadGetTextScopeNextActions(options: {
  diagnostics: ElectronBroadGetTextScopeDiagnostic[];
  sessionName?: string;
}): AgentBrowserNextAction[] {
  return options.diagnostics.map((diagnostic, index) => ({
    id:
      index === 0
        ? "snapshot-for-electron-text-scope"
        : `snapshot-for-electron-text-scope-${index + 1}`,
    params: { args: withOptionalSessionArgs(options.sessionName, ["snapshot", "-i"]) },
    reason: `Refresh Electron refs before trusting broad get text selector ${JSON.stringify(diagnostic.selector)}.`,
    safety:
      "Read-only snapshot; prefer a current @ref or narrower selector before extracting app-shell text.",
    tool: "agent_browser" as const,
  }));
}

function looksLikeFunctionEvalStdin(stdin: string | undefined): boolean {
  const trimmed = stdin?.trim();
  if (!trimmed) return false;
  return (
    /^(?:async\s+)?function\b/.test(trimmed) ||
    /^(?:async\s*)?\([^)]*\)\s*=>/.test(trimmed) ||
    /^(?:async\s+)?[A-Za-z_$][\w$]*\s*=>/.test(trimmed)
  );
}

function isPlainEmptyObject(value: RuntimeValue): boolean {
  if (!isRecord(value) || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return (prototype === Object.prototype || prototype === null) && Object.keys(value).length === 0;
}

export function getEvalStdinHint(options: {
  command?: string;
  data: BrowserDiagnosticData;
  stdin?: string;
}) {
  if (
    options.command !== "eval" ||
    !looksLikeFunctionEvalStdin(options.stdin) ||
    !isRecord(options.data)
  )
    return undefined;
  const result = options.data.result;
  if (!isPlainEmptyObject(result)) return undefined;
  return {
    reason:
      "eval --stdin received a function-shaped snippet and the upstream JSON result was an empty object, which often means the function itself was returned or serialized instead of invoked.",
    suggestion:
      "Pass a plain expression such as `({ title: document.title })`, or invoke the function explicitly, for example `(() => ({ title: document.title }))()`.",
  };
}

export function formatEvalStdinHintText(
  hint: ReturnType<typeof getEvalStdinHint>,
): string | undefined {
  return hint ? `Eval stdin hint: ${hint.reason} ${hint.suggestion}` : undefined;
}

export function getEvalResultWarning(options: {
  command?: string;
  data: BrowserDiagnosticData;
  navigationSummary?: { url?: string };
  pageUrl?: string;
  stdin?: string;
}) {
  if (
    options.command !== "eval" ||
    !options.stdin?.trim() ||
    !isRecord(options.data) ||
    options.data.result !== null
  )
    return undefined;
  const pageUrl =
    options.pageUrl?.trim() ??
    options.navigationSummary?.url?.trim() ??
    extractNavigationSummaryFromData(options.data)?.url;
  if (!pageUrl || !/^file:/i.test(pageUrl)) return undefined;
  const trimmed = options.stdin.trim();
  if (/^(?:null|undefined)$/i.test(trimmed)) return undefined;
  return {
    reason:
      "eval --stdin returned null on a file:// page; upstream may not expose full DOM semantics for local fixtures.",
    suggestion:
      "Treat this as inconclusive verification. Use snapshot -i, get text on current @refs, screenshot evidence, or a reachable http(s) fixture before concluding DOM state.",
  };
}

export function formatEvalResultWarningText(
  warning: ReturnType<typeof getEvalResultWarning>,
): string | undefined {
  return warning ? `Eval result warning: ${warning.reason} ${warning.suggestion}` : undefined;
}

export async function getArtifactCleanupGuidance(options: {
  command?: string;
  cwd: string;
  manifest?: SessionArtifactManifest;
  succeeded: boolean;
}): Promise<ArtifactCleanupGuidance | undefined> {
  if (!options.succeeded || !isCloseCommand(options.command) || !options.manifest) return undefined;
  const explicitEntries = options.manifest.entries.filter(
    (entry) => entry.storageScope === "explicit-path",
  );
  if (explicitEntries.length === 0) return undefined;
  const explicitArtifactPaths: string[] = [];
  const seenPaths = new Set<string>();
  for (const entry of explicitEntries) {
    if (explicitArtifactPaths.length >= 10) break;
    const displayPath = entry.path;
    if (seenPaths.has(displayPath)) continue;
    const absolutePath =
      entry.absolutePath ??
      (isAbsolute(entry.path) ? entry.path : resolve(options.cwd, entry.path));
    try {
      await stat(absolutePath);
    } catch {
      continue;
    }
    seenPaths.add(displayPath);
    explicitArtifactPaths.push(displayPath);
  }
  if (explicitArtifactPaths.length === 0) return undefined;
  return {
    explicitArtifactPaths,
    note: "Closing the browser session does not delete explicit screenshots, downloads, PDFs, traces, HAR files, or recordings; clean existing paths with host file tools when no longer needed.",
    owner: "host-file-tools",
    summary: formatSessionArtifactRetentionSummary(options.manifest),
  };
}

export function formatArtifactCleanupGuidanceText(
  guidance: ArtifactCleanupGuidance | undefined,
): string | undefined {
  if (!guidance || guidance.explicitArtifactPaths.length === 0) return undefined;
  const explicitCount = guidance.explicitArtifactPaths.length;
  return `Artifact lifecycle: ${explicitCount} explicit artifact${explicitCount === 1 ? "" : "s"} remain${explicitCount === 1 ? "s" : ""}; expand or inspect details.artifactCleanup.explicitArtifactPaths for paths. Browser close does not delete explicit screenshots, downloads, PDFs, traces, HAR files, or recordings; use host file tools for cleanup.`;
}

async function collectManagedSessionCommandData(options: {
  allowManagedSessionTarget?: boolean;
  args: string[];
  cwd: string;
  namespace?: string;
  sessionName: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<{ data?: BrowserDiagnosticData; error?: string }> {
  try {
    return { data: await runSessionCommandData({ ...options, pinNamespace: true }) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

async function collectElectronManagedSessionUrl(options: {
  cwd: string;
  namespace?: string;
  sessionName: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<{ error?: string; url?: string }> {
  const urlResult = await collectManagedSessionCommandData({
    args: ["get", "url"],
    cwd: options.cwd,
    namespace: options.namespace,
    sessionName: options.sessionName,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
  });
  const url = boundElectronProbeString(
    extractStringResultField(urlResult.data, "result") ??
      extractStringResultField(urlResult.data, "url"),
    300,
  );
  return urlResult.error ? { error: urlResult.error } : { url };
}

export async function collectElectronManagedSessionTarget(options: {
  allowManagedSessionTarget?: boolean;
  cwd: string;
  namespace?: string;
  sessionName?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<ElectronManagedSessionTarget | undefined> {
  if (!options.sessionName) return undefined;
  const urlResult = await collectManagedSessionCommandData({
    allowManagedSessionTarget: options.allowManagedSessionTarget,
    args: ["get", "url"],
    cwd: options.cwd,
    namespace: options.namespace,
    sessionName: options.sessionName,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
  });
  const url = boundElectronProbeString(
    extractStringResultField(urlResult.data, "result") ??
      extractStringResultField(urlResult.data, "url"),
    300,
  );
  if (urlResult.error || !url)
    return {
      error: urlResult.error ?? "get url returned no active page URL.",
      sessionName: options.sessionName,
    };
  const fileAccessError = await getManagedSessionStateAccessValidationError({
    args: ["get", "title"],
    currentPageUrl: url,
    cwd: options.cwd,
  });
  if (fileAccessError) return { error: fileAccessError, sessionName: options.sessionName, url };
  const titleResult = await collectManagedSessionCommandData({
    allowManagedSessionTarget: options.allowManagedSessionTarget,
    args: ["get", "title"],
    cwd: options.cwd,
    namespace: options.namespace,
    sessionName: options.sessionName,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
  });
  const title = boundElectronProbeString(
    extractStringResultField(titleResult.data, "result") ??
      extractStringResultField(titleResult.data, "title"),
    160,
  );
  const target: ElectronManagedSessionTarget = { sessionName: options.sessionName, title, url };
  if (titleResult.error) target.error = titleResult.error;
  return target;
}

export async function collectQaAttachedTarget(options: {
  currentTarget?: SessionTabTarget;
  cwd: string;
  namespace?: string;
  sessionName?: string;
  signal?: AbortSignal;
}): Promise<QaAttachedTarget | undefined> {
  if (!options.sessionName) return undefined;
  if (options.currentTarget?.title || options.currentTarget?.url)
    return {
      sessionName: options.sessionName,
      title: options.currentTarget.title,
      url: options.currentTarget.url,
    };
  return collectElectronManagedSessionTarget({
    cwd: options.cwd,
    namespace: options.namespace,
    sessionName: options.sessionName,
    signal: options.signal,
  });
}

export function formatQaAttachedTargetText(
  target: QaAttachedTarget | undefined,
): string | undefined {
  if (!target) return undefined;
  return ["QA attached target:", target.sessionName, target.title, target.url]
    .filter((part): part is string => part !== undefined && part.length > 0)
    .join(" — ");
}

export function buildQaAttachedRecoveryNextActions(
  sessionName: string | undefined,
): AgentBrowserNextAction[] {
  const sessionArgs = (args: string[]) => withOptionalSessionArgs(sessionName, args);
  return [
    buildNextToolAction({
      args: sessionArgs(["tab", "list"]),
      id: "list-tabs-before-qa-attached",
      reason: "Inspect the connected session tabs before retrying qa.attached.",
      safety: "Read-only tab listing for the attached session.",
    }),
    buildNextToolAction({
      args: sessionArgs(["snapshot", "-i"]),
      id: "snapshot-before-qa-attached",
      reason: "Capture interactive refs on the active http(s) page before retrying qa.attached.",
      safety: "Read-only snapshot; confirms a renderable page is selected.",
    }),
  ];
}

export async function validateQaAttachedPrecondition(options: {
  cwd: string;
  namespace?: string;
  sessionName?: string;
  signal?: AbortSignal;
}): Promise<QaAttachedPreconditionFailure | undefined> {
  if (!options.sessionName) {
    return {
      error: "qa.attached requires an active attached session with a resolvable session name.",
      nextActions: buildQaAttachedRecoveryNextActions(options.sessionName),
    };
  }
  const urlProbe = await collectElectronManagedSessionUrl({
    cwd: options.cwd,
    namespace: options.namespace,
    sessionName: options.sessionName,
    signal: options.signal,
  });
  if (urlProbe.error) {
    return {
      error: `qa.attached could not read the attached session URL: ${urlProbe.error}. Run tab list or snapshot -i before retrying qa.attached.`,
      nextActions: buildQaAttachedRecoveryNextActions(options.sessionName),
    };
  }
  const url = urlProbe.url?.trim();
  if (!url) {
    return {
      error:
        "qa.attached requires an attached session with a readable http(s) page URL. Run tab list, select a stable tab, then snapshot -i before retrying.",
      nextActions: buildQaAttachedRecoveryNextActions(options.sessionName),
    };
  }
  if (!isHttpOrHttpsUrl(url)) {
    return {
      error: `qa.attached requires an http(s) page URL; the current attached URL is "${url}". Use tab list and snapshot -i to recover a web surface before retrying.`,
      nextActions: buildQaAttachedRecoveryNextActions(options.sessionName),
    };
  }
  return undefined;
}

function getTopLevelFillInvocation(commandTokens: string[]): FillInvocation | undefined {
  if (commandTokens[0] !== "fill" || commandTokens.length < 3) return undefined;
  const selector = commandTokens[1];
  const expected = commandTokens.slice(2).join(" ");
  if (!selector || expected.length === 0) return undefined;
  const refId = /^@?(e\d+)$/.exec(selector)?.[1];
  const invocation: FillInvocation = { expected, selector };
  if (refId) invocation.refId = refId;
  return invocation;
}

function shouldVerifyContenteditableFill(
  fill: { refId?: string } | undefined,
  refSnapshot?: SessionRefSnapshot,
): boolean {
  if (!fill?.refId) return false;
  const ref = refSnapshot?.refs?.[fill.refId];
  if (!ref) return false;
  return (
    ref.isContentEditable === true &&
    (ref.role === "generic" || ref.role === "unknown" || ref.role === "textbox")
  );
}

export function buildFillVerificationNextActions(
  diagnostic: FillVerificationDiagnostic,
  sessionName: string | undefined,
): AgentBrowserNextAction[] {
  return [
    {
      id: "inspect-after-fill-verification",
      params: { args: withOptionalSessionArgs(sessionName, ["snapshot", "-i"]) },
      reason:
        "Refresh the UI after a fill that reported success but did not appear to update the target.",
      safety: "Read-only snapshot; use current refs before retrying.",
      tool: "agent_browser",
    },
    {
      id: "verify-filled-value",
      params: {
        args: withOptionalSessionArgs(sessionName, ["get", diagnostic.method, diagnostic.selector]),
      },
      reason: `Check the target ${diagnostic.method} directly before submitting or creating files.`,
      safety: "Read-only check; selector may still be stale if the UI rerendered.",
      tool: "agent_browser",
    },
  ];
}

function extractFillVerificationValue(data: BrowserDiagnosticData): string | undefined {
  if (hasRuntimeType(data, "string")) return data;
  if (!isRecord(data)) return undefined;
  if (hasRuntimeType(data.value, "string")) return data.value;
  if (hasRuntimeType(data.result, "string")) return data.result;
  return undefined;
}

export async function collectFillVerificationDiagnostic(options: {
  commandTokens: string[];
  cwd: string;
  forceValueVerification?: boolean;
  namespace?: string;
  refSnapshot?: SessionRefSnapshot;
  sessionName?: string;
  signal?: AbortSignal;
}): Promise<FillVerificationDiagnostic | undefined> {
  const fill = getTopLevelFillInvocation(options.commandTokens);
  if (!fill || !options.sessionName) return undefined;
  const contenteditable = shouldVerifyContenteditableFill(fill, options.refSnapshot);
  if (!contenteditable && !options.forceValueVerification) return undefined;
  const method = contenteditable ? "text" : "value";
  let valueData: BrowserDiagnosticData;
  try {
    valueData = await runSessionCommandData({
      args: ["get", method, fill.selector],
      cwd: options.cwd,
      namespace: options.namespace,
      sessionName: options.sessionName,
      signal: options.signal,
      timeoutMs: ELECTRON_FILL_VERIFICATION_TIMEOUT_MS,
    });
  } catch {
    return undefined;
  }
  const actual = extractFillVerificationValue(valueData);
  if (actual === undefined || actual === fill.expected) return undefined;
  const reason = contenteditable ? "contenteditable-fill-mismatch" : "value-fill-mismatch";
  const actualPreview =
    actual.length > 0 ? `"${boundElectronProbeString(actual, 80)}"` : `an empty ${method}`;
  const diagnostic: FillVerificationDiagnostic = {
    actual: actual.length > 0 ? boundElectronProbeString(actual, 160) : "",
    expected: boundElectronProbeString(fill.expected, 160) ?? fill.expected,
    method,
    nextActionIds: [],
    reason,
    selector: fill.selector,
    status: "mismatch",
    summary: `Fill verification warning: fill ${fill.selector} reported success, but get ${method} returned ${actualPreview}.`,
  };
  diagnostic.nextActionIds = buildFillVerificationNextActions(diagnostic, options.sessionName).map(
    (action) => action.id,
  );
  return diagnostic;
}

export function formatFillVerificationText(
  diagnostic: FillVerificationDiagnostic | undefined,
): string | undefined {
  if (!diagnostic) return undefined;
  const actual =
    diagnostic.actual !== undefined
      ? `actual "${diagnostic.actual}"`
      : `actual ${diagnostic.method} unavailable`;
  const recovery =
    diagnostic.reason === "contenteditable-fill-mismatch"
      ? "Contenteditable fill may append or prepend instead of replacing. Re-run snapshot -i, then prefer focus/click plus keyboard shortcut selection or direct keyboard insertion only after verifying the editor state."
      : "Re-run snapshot -i, then prefer click/focus plus keyboard type for custom quick-input controls before submitting.";
  return `${diagnostic.summary}\nExpected: "${diagnostic.expected}"; ${actual}.\nNext: ${recovery}`;
}

export async function collectVisibleRefFallbackDiagnostic(options: {
  commandTokens: string[];
  compiledSemanticAction?: CompiledAgentBrowserSemanticAction;
  cwd: string;
  namespace?: string;
  sessionName?: string;
  signal?: AbortSignal;
}): Promise<VisibleRefFallbackDiagnostic | undefined> {
  if (!options.sessionName) return undefined;
  const target = getVisibleRefFallbackTarget({
    commandTokens: options.commandTokens,
    compiledSemanticAction: options.compiledSemanticAction,
  });
  if (!target) return undefined;
  const snapshotData = await runSessionCommandData({
    args: ["snapshot", "-i"],
    cwd: options.cwd,
    namespace: options.namespace,
    sessionName: options.sessionName,
    signal: options.signal,
  });
  return buildVisibleRefFallbackDiagnosticFromSnapshot({ snapshotData, target });
}

interface ElectronHandoffOptions {
  cwd: string;
  handoff: "connect" | "snapshot" | "tabs";
  namespace?: string;
  sessionName?: string;
  signal?: AbortSignal;
}

interface ElectronHandoffSnapshot {
  refSnapshot?: SessionRefSnapshot;
  snapshot: BrowserDiagnosticData;
  snapshotRetryCount: number;
}

const ELECTRON_HANDOFF_SNAPSHOT_RETRY_LIMIT = 2;
const ELECTRON_HANDOFF_SNAPSHOT_RETRY_DELAY_MS = 250;

function throwIfElectronHandoffAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error("Electron handoff was aborted.");
}

function runElectronHandoffCommand(
  options: ElectronHandoffOptions,
  args: string[],
): Promise<BrowserDiagnosticData> {
  return runSessionCommandData({
    args,
    cwd: options.cwd,
    namespace: options.namespace,
    sessionName: options.sessionName,
    signal: options.signal,
    throwOnFailure: true,
  });
}

async function readElectronHandoffPageUrl(options: ElectronHandoffOptions): Promise<string> {
  throwIfElectronHandoffAborted(options.signal);
  const urlData = await runElectronHandoffCommand(options, ["get", "url"]);
  throwIfElectronHandoffAborted(options.signal);
  const url =
    extractStringResultField(urlData, "result") ?? extractStringResultField(urlData, "url");
  if (!url) throw new Error("Electron handoff get url returned no active page URL.");
  return url;
}

function hasSnapshotRefs(refSnapshot: SessionRefSnapshot | undefined): boolean {
  return (refSnapshot?.refIds.length ?? 0) > 0;
}

async function readElectronHandoffSnapshot(
  options: ElectronHandoffOptions,
): Promise<ElectronHandoffSnapshot> {
  let snapshot = await runElectronHandoffCommand(options, ["snapshot", "-i"]);
  let refSnapshot = extractRefSnapshotFromData(snapshot);
  let snapshotRetryCount = 0;
  while (
    !hasSnapshotRefs(refSnapshot) &&
    snapshotRetryCount < ELECTRON_HANDOFF_SNAPSHOT_RETRY_LIMIT
  ) {
    throwIfElectronHandoffAborted(options.signal);
    snapshotRetryCount += 1;
    await sleepMs(ELECTRON_HANDOFF_SNAPSHOT_RETRY_DELAY_MS);
    throwIfElectronHandoffAborted(options.signal);
    snapshot = await runElectronHandoffCommand(options, ["snapshot", "-i"]);
    refSnapshot = extractRefSnapshotFromData(snapshot);
  }
  return { refSnapshot, snapshot, snapshotRetryCount };
}

export async function collectElectronHandoff(
  options: ElectronHandoffOptions,
): Promise<ElectronHandoffSummary> {
  if (options.handoff === "connect") return { handoff: "connect" };
  const url = await readElectronHandoffPageUrl(options);
  const fileAccessError = await getManagedSessionStateAccessValidationError({
    args: ["snapshot", "-i"],
    currentPageUrl: url,
    cwd: options.cwd,
  });
  if (fileAccessError)
    return {
      error: fileAccessError,
      failureCategory: "validation-error",
      handoff: options.handoff,
    };
  const tabs = await runElectronHandoffCommand(options, ["tab", "list"]);
  throwIfElectronHandoffAborted(options.signal);
  if (options.handoff === "tabs") return { handoff: "tabs", tabs };
  const { refSnapshot, snapshot, snapshotRetryCount } = await readElectronHandoffSnapshot(options);
  const handoff: ElectronHandoffSummary = { handoff: "snapshot", refSnapshot, snapshot, tabs };
  if (snapshotRetryCount > 0) handoff.snapshotRetryCount = snapshotRetryCount;
  return handoff;
}
