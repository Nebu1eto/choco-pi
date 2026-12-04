import { boundElectronProbeString } from "../../electron/cdp.ts";
import { getManagedSessionStateAccessValidationError } from "../../managed-session-state-policy.ts";
import { extractStringResultField, runSessionCommandData } from "../browser-run/session-state.ts";
import { ElectronManagedSessionPolicyError } from "./managed-session-policy.ts";
import {
  extractElectronFocusedElement,
  extractElectronProbeTabs,
  summarizeElectronProbeSnapshot,
  type ElectronProbeCommandData,
  type ElectronProbeResult,
} from "./probe-parsing.ts";

const ELECTRON_FOCUSED_ELEMENT_EVAL = `(() => {
	const clean = (value, max = 80) => {
	if (typeof value !== "string") return undefined;
	const normalized = value.replace(/\\s+/g, " ").trim();
	if (!normalized) return undefined;
	return normalized.length > max ? normalized.slice(0, max - 3) + "..." : normalized;
	};
	const describeElement = (element) => {
	if (!element || !(element instanceof Element)) return undefined;
	const tagName = element.tagName.toLowerCase();
	const inputLike = element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement;
	const contentEditable = element instanceof HTMLElement && element.isContentEditable;
	const containerLike = tagName === "body" || tagName === "html";
	const rawText = element.textContent || "";
	const exposeText = !inputLike && !contentEditable && !containerLike;
	const text = exposeText ? clean(rawText) : undefined;
	return {
		tagName: clean(tagName, 40),
		role: clean(element.getAttribute("role") || "", 60),
		name: clean(element.getAttribute("aria-label") || element.getAttribute("title") || text || "", 80),
		id: clean(element.id || "", 80),
		type: clean(element.getAttribute("type") || "", 40),
		placeholder: clean(element.getAttribute("placeholder") || "", 80),
		ariaLabel: clean(element.getAttribute("aria-label") || "", 80),
		title: clean(element.getAttribute("title") || "", 80),
		textLength: !exposeText && rawText ? rawText.length : undefined,
		textPreview: text,
		valueLength: inputLike && typeof element.value === "string" ? element.value.length : undefined,
		isContentEditable: contentEditable || undefined,
	};
	};
	return { focusedElement: describeElement(document.activeElement) };
})()`;

interface ElectronProbeCommandContext {
  cwd: string;
  namespace?: string;
  sessionName: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

interface ElectronProbeCommandRequest {
  args: string[];
  stdin?: string;
}

interface ElectronProbeCommandOutcome {
  data?: ElectronProbeCommandData;
  error?: string;
}

interface OptionalElectronProbeCommand {
  label: string;
  request: ElectronProbeCommandRequest;
}

interface OptionalElectronProbeOutcomes {
  focusedElement: ElectronProbeCommandOutcome;
  snapshot: ElectronProbeCommandOutcome;
  tabs: ElectronProbeCommandOutcome;
  title: ElectronProbeCommandOutcome;
}

const OPTIONAL_ELECTRON_PROBE_COMMANDS = {
  title: { label: "get title", request: { args: ["get", "title"] } },
  focusedElement: {
    label: "focused element",
    request: { args: ["eval", "--stdin"], stdin: ELECTRON_FOCUSED_ELEMENT_EVAL },
  },
  tabs: { label: "tab list", request: { args: ["tab", "list"] } },
  snapshot: { label: "snapshot", request: { args: ["snapshot", "-i"] } },
} satisfies Record<keyof OptionalElectronProbeOutcomes, OptionalElectronProbeCommand>;

async function runElectronProbeCommandData(
  context: ElectronProbeCommandContext,
  request: ElectronProbeCommandRequest,
): Promise<ElectronProbeCommandOutcome> {
  try {
    return {
      data: await runSessionCommandData({
        ...context,
        ...request,
        allowManagedSessionTarget: true,
        pinNamespace: true,
        throwOnFailure: true,
      }),
    };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function extractProbeStringResult(
  data: ElectronProbeCommandData,
  field: "title" | "url",
  maxLength: number,
): string | undefined {
  return boundElectronProbeString(
    extractStringResultField(data, "result") ?? extractStringResultField(data, field),
    maxLength,
  );
}

async function readAccessibleElectronProbeUrl(
  context: ElectronProbeCommandContext,
): Promise<string> {
  const urlResult = await runElectronProbeCommandData(context, { args: ["get", "url"] });
  if (urlResult.error) throw new Error(`get url: ${urlResult.error}`);
  const url = extractProbeStringResult(urlResult.data, "url", 300);
  if (!url) throw new Error("get url returned no active page URL.");
  const fileAccessError = await getManagedSessionStateAccessValidationError({
    args: ["snapshot", "-i"],
    currentPageUrl: url,
    cwd: context.cwd,
  });
  if (fileAccessError) throw new ElectronManagedSessionPolicyError(fileAccessError);
  return url;
}

async function runOptionalElectronProbeCommands(
  context: ElectronProbeCommandContext,
): Promise<OptionalElectronProbeOutcomes> {
  const commands = OPTIONAL_ELECTRON_PROBE_COMMANDS;
  const title = await runElectronProbeCommandData(context, commands.title.request);
  const focusedElement = await runElectronProbeCommandData(
    context,
    commands.focusedElement.request,
  );
  const tabs = await runElectronProbeCommandData(context, commands.tabs.request);
  const snapshot = await runElectronProbeCommandData(context, commands.snapshot.request);
  return { focusedElement, snapshot, tabs, title };
}

function collectOptionalProbeErrors(outcomes: OptionalElectronProbeOutcomes): string[] {
  const commandOrder: Array<keyof OptionalElectronProbeOutcomes> = [
    "title",
    "focusedElement",
    "tabs",
    "snapshot",
  ];
  return commandOrder.flatMap((command) => {
    const { error } = outcomes[command];
    if (!error) return [];
    const label = OPTIONAL_ELECTRON_PROBE_COMMANDS[command].label;
    return [boundElectronProbeString(`${label}: ${error}`, 240) ?? "probe command failed"];
  });
}

function getElectronProbeSummary(probe: Omit<ElectronProbeResult, "summary">): string {
  const parts = [
    probe.title ? `title "${probe.title}"` : undefined,
    probe.url ? `url ${probe.url}` : undefined,
    probe.focusedElement ? "focused element" : undefined,
    probe.tabs ? `${probe.tabs.total} tab(s)` : undefined,
    probe.snapshot ? `${probe.snapshot.refCount} ref(s)` : undefined,
  ].filter((item): item is string => item !== undefined);
  return parts.length > 0
    ? `Electron probe collected ${parts.join(", ")}.`
    : "Electron probe did not return current session state.";
}

export async function collectElectronProbe(
  context: ElectronProbeCommandContext,
): Promise<ElectronProbeResult> {
  const url = await readAccessibleElectronProbeUrl(context);
  const outcomes = await runOptionalElectronProbeCommands(context);
  const errors = collectOptionalProbeErrors(outcomes);
  const { activeTab, tabs } = extractElectronProbeTabs(outcomes.tabs.data);
  const { refSnapshot, snapshot } = summarizeElectronProbeSnapshot(outcomes.snapshot.data);
  const probeWithoutSummary = {
    activeTab,
    focusedElement: extractElectronFocusedElement(outcomes.focusedElement.data),
    errors: errors.length > 0 ? errors : undefined,
    refSnapshot,
    sessionName: context.sessionName,
    snapshot,
    status: errors.length === 0 ? ("succeeded" as const) : ("partial" as const),
    tabs,
    title: extractProbeStringResult(outcomes.title.data, "title", 160),
    url,
  };
  return { ...probeWithoutSummary, summary: getElectronProbeSummary(probeWithoutSummary) };
}
