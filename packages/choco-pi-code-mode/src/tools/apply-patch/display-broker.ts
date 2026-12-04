import type { BoundaryValue } from "../boundary.ts";
import { isMutableBoundaryArray, isObjectValue, isStringValue } from "../boundary.ts";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { ApplyPatchDisplayData } from "../../apply-patch-display.ts";
import {
  APPLY_PATCH_DISPLAY_AVAILABLE_CHANNEL,
  APPLY_PATCH_DISPLAY_PROTOCOL,
  APPLY_PATCH_DISPLAY_REQUEST_CHANNEL,
  type ApplyPatchDisplayBroker,
  isApplyPatchDisplayRequest,
} from "./display-protocol.ts";
import { type ApplyPatchToolDetails, isApplyPatchToolDetails } from "./render-state.ts";

interface ApplyPatchDisplayEvent {
  toolName: string;
  toolCallId: string;
  input: unknown;
  content: unknown;
  details: unknown;
  isError: boolean;
}

interface NestedTrace {
  id?: unknown;
  name?: unknown;
  input?: unknown;
  status?: unknown;
  result?: unknown;
  error?: unknown;
}

interface TextContentResult {
  content?: string | undefined;
}

interface CapturedApplyPatchCall {
  input: string;
  content?: string | undefined;
  details?: ApplyPatchToolDetails | undefined;
  error?: string | undefined;
  isError?: boolean | undefined;
}

export interface CapturedApplyPatchOutcome {
  content?: string | undefined;
  details?: ApplyPatchToolDetails | undefined;
  error?: string | undefined;
  isError: boolean;
}

const MAX_DISPLAY_IDS = 256;

interface ActiveApplyPatchDisplay {
  shouldCompact(toolCallId?: string, executionStarted?: boolean): boolean;
  recordInput(toolCallId: string, input: string): void;
  recordOutcome(toolCallId: string, outcome: CapturedApplyPatchOutcome): void;
}

let activeDisplay: ActiveApplyPatchDisplay | undefined;

export function shouldCompactApplyPatchDisplay(
  toolCallId?: string,
  executionStarted?: boolean,
): boolean {
  return activeDisplay?.shouldCompact(toolCallId, executionStarted) ?? false;
}

export function recordApplyPatchDisplayInput(toolCallId: string, input: string): void {
  activeDisplay?.recordInput(toolCallId, input);
}

export function recordApplyPatchDisplayOutcome(
  toolCallId: string,
  outcome: CapturedApplyPatchOutcome,
): void {
  activeDisplay?.recordOutcome(toolCallId, outcome);
}

interface DisplayBrokerState {
  active: boolean;
  registrations: Map<string, number>;
  captured: Map<string, CapturedApplyPatchCall>;
  pending: Map<string, ApplyPatchDisplayData>;
  emitted: Set<string>;
  activeCalls: Set<string>;
  displayedCalls: Set<string>;
}

export function registerApplyPatchDisplayBroker(pi: ExtensionAPI): void {
  const state: DisplayBrokerState = {
    active: true,
    registrations: new Map(),
    captured: new Map(),
    pending: new Map(),
    emitted: new Set(),
    activeCalls: new Set(),
    displayedCalls: new Set(),
  };
  const broker = createDisplayBroker(state);
  const controller = createDisplayController(state);
  activeDisplay = controller;

  const announce = () => {
    if (state.active) pi.events.emit(APPLY_PATCH_DISPLAY_AVAILABLE_CHANNEL, broker);
  };
  pi.events.on(APPLY_PATCH_DISPLAY_REQUEST_CHANNEL, (value) => {
    if (isApplyPatchDisplayRequest(value)) announce();
  });
  pi.on("tool_execution_start", (event) => {
    if (event.toolName === "apply_patch" && isCollecting(state))
      state.activeCalls.add(event.toolCallId);
  });
  pi.on("tool_result", (event) => {
    if (isCollecting(state)) queuePendingDisplays(state, event);
    return undefined;
  });
  pi.on("turn_end", () => {
    flushPendingDisplays(pi, state);
  });
  pi.on("session_start", (_event, ctx) => {
    rememberDisplayedCalls(state, ctx.sessionManager.getEntries());
  });
  pi.on("session_before_switch", () => {
    resetCallTracking(state);
  });
  pi.on("session_shutdown", () => {
    state.active = false;
    state.registrations.clear();
    resetCallTracking(state);
    if (activeDisplay === controller) activeDisplay = undefined;
  });
  announce();
}

function isCollecting(state: DisplayBrokerState): boolean {
  return state.active && state.registrations.size > 0;
}

function createDisplayBroker(state: DisplayBrokerState): ApplyPatchDisplayBroker {
  const { registrations } = state;
  return {
    protocol: APPLY_PATCH_DISPLAY_PROTOCOL,
    isActive: () => state.active,
    register(customType) {
      if (!state.active) return () => {};
      registrations.set(customType, (registrations.get(customType) ?? 0) + 1);
      return () => {
        const count = registrations.get(customType) ?? 0;
        if (count <= 1) registrations.delete(customType);
        else registrations.set(customType, count - 1);
      };
    },
  };
}

function createDisplayController(state: DisplayBrokerState): ActiveApplyPatchDisplay {
  return {
    shouldCompact(toolCallId, executionStarted) {
      if (!state.active || !toolCallId) return false;
      if (state.displayedCalls.has(toolCallId)) return true;
      if (state.registrations.size === 0) return false;
      if (executionStarted === false) return false;
      return state.activeCalls.has(toolCallId);
    },
    recordInput(toolCallId, input) {
      if (!isCollecting(state)) return;
      state.activeCalls.add(toolCallId);
      state.captured.set(toolCallId, { ...state.captured.get(toolCallId), input });
      boundMap(state.captured);
    },
    recordOutcome(toolCallId, outcome) {
      if (!isCollecting(state)) return;
      state.activeCalls.add(toolCallId);
      const call = state.captured.get(toolCallId);
      if (!call) return;
      state.captured.set(toolCallId, { ...call, ...outcome });
    },
  };
}

function queuePendingDisplays(state: DisplayBrokerState, event: ApplyPatchDisplayEvent): void {
  for (const data of collectApplyPatchDisplayData(event, state.captured)) {
    if (!state.emitted.has(data.toolCallId)) state.pending.set(data.toolCallId, data);
  }
}

function flushPendingDisplays(pi: ExtensionAPI, state: DisplayBrokerState): void {
  for (const [toolCallId, data] of state.pending) {
    if (appendToRegisteredDisplays(pi, state.registrations, data)) {
      state.emitted.add(toolCallId);
      boundSet(state.emitted);
      state.displayedCalls.add(toolCallId);
    }
    state.captured.delete(toolCallId);
  }
  state.pending.clear();
  state.activeCalls.clear();
}

function appendToRegisteredDisplays(
  pi: ExtensionAPI,
  registrations: Map<string, number>,
  data: ApplyPatchDisplayData,
): boolean {
  let appended = false;
  for (const customType of registrations.keys()) {
    pi.appendEntry(customType, data);
    appended = true;
  }
  return appended;
}

function rememberDisplayedCalls(
  state: DisplayBrokerState,
  entries: ReadonlyArray<SessionEntry>,
): void {
  for (const entry of entries) {
    if (
      entry.type !== "custom" ||
      !state.registrations.has(entry.customType) ||
      !entry.data ||
      !isObjectValue(entry.data) ||
      !isStringValue(entry.data.toolCallId)
    )
      continue;
    state.displayedCalls.add(entry.data.toolCallId);
  }
}

function resetCallTracking(state: DisplayBrokerState): void {
  state.captured.clear();
  state.pending.clear();
  state.emitted.clear();
  state.activeCalls.clear();
  state.displayedCalls.clear();
}

function collectApplyPatchDisplayData(
  event: ApplyPatchDisplayEvent,
  captured: Map<string, CapturedApplyPatchCall>,
): ApplyPatchDisplayData[] {
  if (event.toolName === "apply_patch") return directDisplayData(event);
  if (event.toolName !== "exec" && event.toolName !== "wait") return [];
  return nestedTraces(event.details).flatMap((trace) => nestedDisplayData(trace, captured));
}

function directDisplayData(event: ApplyPatchDisplayEvent): ApplyPatchDisplayData[] {
  const input = patchInput(event.input);
  if (input === undefined) return [];
  const text = textContent(event.content);
  const isError = event.isError || isPartialFailure(event.details);
  const data: ApplyPatchDisplayData = {
    toolCallId: event.toolCallId,
    input,
    isError,
    source: "direct",
  };
  if (isApplyPatchToolDetails(event.details)) data.details = event.details;
  if (text.content !== undefined) data.content = text.content;
  if (isError && text.content) data.error = text.content;
  return [data];
}

function nestedDisplayData(
  trace: NestedTrace,
  captured: Map<string, CapturedApplyPatchCall>,
): ApplyPatchDisplayData[] {
  const traceId = settledApplyPatchTraceId(trace);
  if (traceId === undefined) return [];
  const call = captured.get(traceId);
  const input = call?.input ?? patchInput(trace.input);
  if (input === undefined) return [];
  const outcome = resolveNestedOutcome(trace, call);
  const data: ApplyPatchDisplayData = {
    toolCallId: traceId,
    input,
    isError:
      trace.status === "error" || call?.isError === true || isPartialFailure(outcome.details),
    source: "nested",
  };
  if (outcome.details) data.details = outcome.details;
  if (outcome.content) data.content = outcome.content;
  if (outcome.error) data.error = outcome.error;
  return [data];
}

function settledApplyPatchTraceId(trace: NestedTrace): string | undefined {
  if (trace.name !== "apply_patch" || trace.status === "running") return undefined;
  return isStringValue(trace.id) ? trace.id : undefined;
}

interface NestedTraceOutcome {
  details: ApplyPatchToolDetails | undefined;
  content: string | undefined;
  error: string | undefined;
}

function resolveNestedOutcome(
  trace: NestedTrace,
  call: CapturedApplyPatchCall | undefined,
): NestedTraceOutcome {
  const traceResult = traceResultParts(trace.result);
  return {
    details: isApplyPatchToolDetails(traceResult.details) ? traceResult.details : call?.details,
    content: traceResult.content ?? call?.content,
    error: call?.error ?? (isStringValue(trace.error) ? trace.error : undefined),
  };
}

interface TraceResultParts {
  details: BoundaryValue;
  content: string | undefined;
}

function traceResultParts(result: BoundaryValue): TraceResultParts {
  if (!result || !isObjectValue(result)) return { details: undefined, content: undefined };
  return {
    details: "details" in result ? result.details : undefined,
    content: "content" in result ? textContent(result.content).content : undefined,
  };
}

function isPartialFailure(value: BoundaryValue): boolean {
  return isApplyPatchToolDetails(value) && value.status === "partial_failure";
}

function nestedTraces(details: BoundaryValue): NestedTrace[] {
  if (!details || !isObjectValue(details) || !("traces" in details)) return [];
  const traces = details.traces;
  return isMutableBoundaryArray(traces)
    ? traces.filter((trace): trace is NestedTrace => Boolean(trace && isObjectValue(trace)))
    : [];
}

function patchInput(input: BoundaryValue): string | undefined {
  if (isStringValue(input)) return input;
  if (!input || !isObjectValue(input)) return undefined;
  for (const key of ["input", "patchText", "patch"]) {
    const value = input[key];
    if (isStringValue(value)) return value;
  }
  return undefined;
}

function textContent(content: BoundaryValue): TextContentResult {
  if (!isMutableBoundaryArray(content)) return {};
  const text = content
    .filter((item): item is { type: "text"; text: string } =>
      Boolean(item && isObjectValue(item) && item.type === "text" && isStringValue(item.text)),
    )
    .map((item) => item.text)
    .join("\n");
  return text ? { content: text } : {};
}

function boundMap(map: Map<string, unknown>): void {
  if (map.size <= MAX_DISPLAY_IDS) return;
  const oldest = map.keys().next().value;
  if (isStringValue(oldest)) map.delete(oldest);
}

function boundSet(set: Set<string>): void {
  if (set.size <= MAX_DISPLAY_IDS) return;
  const oldest = set.values().next().value;
  if (isStringValue(oldest)) set.delete(oldest);
}
