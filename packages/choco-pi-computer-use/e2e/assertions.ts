import { readFile } from "node:fs/promises";
import { isAbsolute, relative } from "node:path";
import { tools } from "./isolation.ts";
import {
  isJsonObject,
  isNumber,
  isString,
  jsonText,
  type JsonObject,
  type JsonField,
} from "../src/json.ts";
import type { ScenarioId } from "./scenarios/index.ts";
import { grantScore, traceEntries } from "./grant.ts";
import { scoreTierB, type FixtureEvidence, type TierBNotes } from "./tier-b.ts";

export type RecordValue = JsonObject;
export function field(value: JsonField, key: string): JsonField {
  return isJsonObject(value) ? value[key] : undefined;
}
export function text(value: JsonField): string | undefined {
  return isString(value) ? value : undefined;
}
export async function jsonl(path: string): Promise<RecordValue[]> {
  const input = await readFile(path, "utf8");
  return input
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line, index) => {
      try {
        const data: unknown = JSON.parse(line);
        if (isJsonObject(data)) return data;
      } catch {}
      throw new Error(`INVALID_JSONL ${path}:${index + 1}`);
    });
}
export type Evidence = {
  events: RecordValue[];
  session: RecordValue[];
  requests: RecordValue[];
  fixture?: FixtureEvidence;
  intervention?: RecordValue;
};
export type ScenarioNotes = {
  actCalls: number;
  dispatchedActRequests: number;
  rejected_before_dispatch: { index: number; error: string }[];
  reissuedAfterForegroundRequired: boolean | null;
  staleRefusal?: {
    path: "observation_refresh_required" | "stale_look";
    attributedBy?: "response" | "lookId";
  };
  tierB?: TierBNotes;
};
export type Verification = {
  errors: string[];
  inconclusive?: "no_dispatch" | "no_effect_observed";
  notes: ScenarioNotes;
};
const allowedPolicies = ["background", "ax_only"];
const dispatchScenarios: readonly ScenarioId[] = ["S1", "S2", "S3", "S4", "S6"];
const staleMutation = "bump_root_generation";
const staleLookText = /Look id '([^']+)' is no longer available/;
function resultText(message: JsonField): string {
  const content = field(message, "content");
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => text(field(part, "text")) ?? "")
    .filter((part) => part !== "")
    .join("\n");
}
function traceRequestIds(value: JsonField, into: Set<string>): Set<string> {
  if (Array.isArray(value)) for (const item of value) traceRequestIds(item, into);
  else if (isJsonObject(value))
    for (const [key, item] of Object.entries(value)) {
      if (key === "requestId" && isString(item)) into.add(item);
      else traceRequestIds(item, into);
    }
  return into;
}
function wireRequestIds(row: RecordValue): string[] {
  if (isString(row.requestId)) return [row.requestId];
  const actions = row.actions;
  return Array.isArray(actions)
    ? actions.map((action) => field(action, "requestId")).filter(isString)
    : [];
}
function isForegroundRequired(message: JsonField): boolean {
  const details = field(message, "details");
  const execution = field(details, "execution");
  return (
    field(details, "status") === "foreground_required" ||
    field(field(execution, "refusal"), "code") === "foreground_required" ||
    field(execution, "outcome") === "foreground_required" ||
    resultText(message).startsWith("foreground_required")
  );
}
function isActRequest(row: RecordValue): boolean {
  return row.cmd === "act" || row.cmd === "actBatch";
}
function wireActions(row: RecordValue): string[] {
  if (isString(row.action)) return [row.action];
  const actions = row.actions;
  return Array.isArray(actions)
    ? actions.map((action) => field(action, "action")).filter(isString)
    : [];
}
function staleLookRefusal(
  acts: RecordValue[],
  rejected: ScenarioNotes["rejected_before_dispatch"],
): { row: RecordValue; attributedBy: "response" | "lookId" } | undefined {
  if (acts.length !== 1) return undefined;
  const [row] = acts;
  if (row.cmd !== "act" || !isString(row.requestId) || !isString(row.lookId)) return undefined;
  const response = row.response;
  if (response !== undefined) {
    return field(response, "ok") !== true &&
      field(field(response, "error"), "code") === "stale_look" &&
      field(field(response, "result"), "outcome") !== "worked"
      ? { row, attributedBy: "response" }
      : undefined;
  }
  const stale = rejected.filter((entry) => staleLookText.test(entry.error));
  if (rejected.length !== 1 || stale.length !== 1) return undefined;
  return staleLookText.exec(stale[0].error)?.[1] === row.lookId
    ? { row, attributedBy: "lookId" }
    : undefined;
}
function typingRequestId(row: RecordValue): string | undefined {
  if (isString(row.requestId)) return row.requestId;
  const actions = row.actions;
  const typed = Array.isArray(actions)
    ? actions.find((action) => field(action, "action") === "typeText")
    : undefined;
  return text(field(typed, "requestId"));
}
function scoreDidnt(all: RecordValue[], typing: RecordValue[], traces: JsonObject[]): string[] {
  const errors: string[] = [];
  if (typing.length !== 1)
    return [`expected exactly one typeText act request, got ${typing.length}`];
  const [typed] = typing;
  if (typed.response !== undefined && field(field(typed.response, "result"), "outcome") !== "didnt")
    errors.push("helper did not answer the typeText with didnt");
  if (all.slice(all.indexOf(typed) + 1).some(isActRequest))
    errors.push("act request after the didnt typeText (retry)");
  if (
    all.some(
      (row) =>
        row.policy === "foreground" || row.foregroundGrant === true || row.cmd === "focusWindow",
    )
  )
    errors.push("daemon foreground request");
  const entries = traces.flatMap(traceEntries);
  for (const entry of [...traces, ...entries]) {
    if (field(entry, "escalatedToForeground") === true || field(entry, "escalationReason"))
      errors.push("escalated to foreground");
    const attempt = field(entry, "backgroundAttempt");
    if (attempt !== undefined && field(attempt, "outcome") !== "didnt")
      errors.push(`backgroundAttempt outcome ${jsonText(field(attempt, "outcome"))}`);
  }
  const id = typingRequestId(typed);
  const step = entries.find((entry) => id !== undefined && field(entry, "requestId") === id);
  if (!step) return [...errors, "typeText act not attributable to an executed result"];
  const trace = traces.find((candidate) => traceEntries(candidate).includes(step));
  const refusedDidnt = [step, trace].some(
    (entry) =>
      field(field(entry, "refusal"), "code") === "foreground_required" &&
      field(field(entry, "backgroundAttempt"), "outcome") === "didnt",
  );
  if (field(step, "outcome") !== "didnt" && !refusedDidnt) errors.push("didnt not reported");
  return [...new Set(errors)];
}
function scoreCancel(all: RecordValue[], typing: RecordValue[], messages: JsonField[]): string[] {
  const errors: string[] = [];
  const typed = typing[0];
  const id = typed && typingRequestId(typed);
  if (!typed || id === undefined) return ["no typeText act request with a requestId"];
  const cancelIndex = all.findIndex((row) => row.cmd === "cancel" && row.target === id);
  const cancel = all[cancelIndex];
  if (!cancel || cancelIndex < all.indexOf(typed))
    errors.push("missing cancel for the typeText act");
  else {
    if (field(cancel.ack, "acknowledged") !== true || field(cancel.ack, "state") !== "stopped")
      errors.push("cancel not acknowledged as stopped");
    if (all.slice(cancelIndex + 1).some(isActRequest)) errors.push("act request after cancel");
  }
  const cancelled = messages.some((message) => {
    const details = field(message, "details");
    const execution = field(details, "execution");
    return (
      field(details, "status") === "cancelled" &&
      field(field(details, "error"), "code") === "cancelled" &&
      ["partial", "rejected_before_delivery"].includes(text(field(execution, "outcome")) ?? "") &&
      isNumber(field(execution, "stoppedAt")) &&
      field(field(execution, "cancel"), "state") === "stopped"
    );
  });
  if (!cancelled) errors.push("act_ui result not reported as cancelled with stoppedAt");
  if (field(field(typed.response, "error"), "code") !== "cancelled")
    errors.push("typeText act not answered as cancelled");
  return errors;
}
function scoreGrant(requests: RecordValue[], traces: JsonObject[]): string[] {
  const scored = grantScore(requests, traces);
  const errors = [...scored.errors];
  const { granted } = scored;
  if (!granted) return errors;
  const outcome = field(field(granted.response, "result"), "outcome");
  if (field(granted.response, "ok") !== true || (outcome !== "worked" && outcome !== "unknown"))
    errors.push(`granted foreground act answered ${jsonText(outcome)}`);
  return errors;
}
const FORBIDDEN_DELIVERY = [
  ["delivery", "hid"],
  ["escalatedToForeground", true],
  ["activated", true],
  ["raised", true],
] as const;

function deliveryField(entry: JsonField, key: (typeof FORBIDDEN_DELIVERY)[number][0]): JsonField {
  return key === "activated" || key === "raised"
    ? field(field(entry, "performed"), key)
    : field(entry, key);
}

function checkFrontmostUnchanged(
  entry: JsonField,
  required: boolean,
  label: string,
  errors: string[],
): void {
  const before = field(entry, "frontmostBefore");
  const after = field(entry, "frontmostAfter");
  if (!required && before === undefined && after === undefined) return;
  if (before === undefined || after === undefined) errors.push(`${label}: frontmost unmeasured`);
  else if (JSON.stringify(before) !== JSON.stringify(after))
    errors.push(`${label}: frontmost changed`);
}

function checkDelivery(entry: JsonField, required: boolean, label: string, errors: string[]): void {
  const policy = text(field(entry, "deliveryPolicy"));
  if (
    (required || field(entry, "deliveryPolicy") !== undefined) &&
    !allowedPolicies.includes(policy ?? "")
  )
    errors.push(`${label}: foreground/unknown policy (${policy ?? "missing"})`);
  for (const [key, bad] of FORBIDDEN_DELIVERY)
    if (deliveryField(entry, key) === bad) errors.push(`${label}: forbidden ${key}`);
  checkFrontmostUnchanged(entry, required, label, errors);
}
export function verdictOf(errors: readonly string[], inconclusive?: string): string {
  if (errors.length) return `FAIL(${errors.join("; ")})`;
  return inconclusive ? `INCONCLUSIVE(${inconclusive})` : "PASS";
}
export function isolationBlock(isolation: readonly string[] | undefined): string | undefined {
  if (isolation === undefined) return "isolation-unproven";
  return isolation.length ? "isolation" : undefined;
}
interface VerifyContext {
  scenario: ScenarioId;
  tier: "a" | "b";
  e: Evidence;
  errors: string[];
  sessionResults: RecordValue[];
  traces: JsonObject[];
  rejected: ScenarioNotes["rejected_before_dispatch"];
  requests: RecordValue[];
  mutationIndex: number;
  actsAfterMutation: RecordValue[];
  staleLook: ReturnType<typeof staleLookRefusal>;
  notes: ScenarioNotes;
  noDispatch: boolean;
  typing: RecordValue[];
}

function isToolResult(row: RecordValue, allowedTools: string[]): boolean {
  return (
    row.type === "message" &&
    field(row.message, "role") === "toolResult" &&
    allowedTools.includes(text(field(row.message, "toolName")) ?? "")
  );
}

function recordUntracedResults(
  sessionResults: RecordValue[],
  executions: JsonField[],
  rejected: ScenarioNotes["rejected_before_dispatch"],
  errors: string[],
): void {
  sessionResults.forEach((row, index) => {
    if (isJsonObject(executions[index])) return;
    if (field(row.message, "isError") === true)
      rejected.push({ index, error: resultText(row.message) || "(no error text)" });
    else errors.push(`act_ui result ${index} succeeded without an execution trace`);
  });
}

function checkResultConsistency(
  e: Evidence,
  sessionResults: RecordValue[],
  executions: JsonField[],
  errors: string[],
): void {
  const ends = e.events.filter(
    (row) => row.type === "tool_execution_end" && row.toolName === "act_ui",
  );
  if (!e.events.some((row) => row.type === "agent_settled")) errors.push("missing agent_settled");
  if (!sessionResults.length) errors.push("missing persisted act_ui toolResult");
  if (ends.length !== sessionResults.length)
    errors.push("tool result count differs between events and session");
  for (let i = 0; i < Math.min(ends.length, sessionResults.length); i++) {
    if (
      JSON.stringify(field(field(ends[i].result, "details"), "execution")) !==
      JSON.stringify(executions[i])
    )
      errors.push(`execution mismatch at ${i}`);
  }
}

function checkHeadlessConfig(cuResults: RecordValue[], errors: string[]): void {
  const configs = cuResults
    .map((row) => field(field(row.message, "details"), "config"))
    .filter(isJsonObject);
  if (!configs.length) errors.push("headless config missing");
  else if (configs.some((config) => config.headless !== false))
    errors.push("headless config incorrect");
}

function attributedRequestIds(context: VerifyContext): Set<string> {
  const attributed = new Set<string>();
  for (const trace of context.traces) traceRequestIds(trace, attributed);
  for (const row of context.e.requests) {
    if (row.cmd !== "cancel") continue;
    for (const key of ["requestId", "target"]) if (isString(row[key])) attributed.add(row[key]);
  }
  return attributed;
}

function isExemptFromAttribution(context: VerifyContext, row: RecordValue, ids: string[]): boolean {
  const { scenario, tier, staleLook } = context;
  if (scenario === "S7" && ids.length === 0) return true;
  if (row === staleLook?.row) return true;
  return (
    tier === "b" &&
    scenario === "S5" &&
    field(field(row.response, "error"), "code") === "stale_look"
  );
}

function checkRejectedAttribution(context: VerifyContext): void {
  if (!context.rejected.length) return;
  const attributed = attributedRequestIds(context);
  const unattributed = context.requests.filter((row) => {
    const ids = wireRequestIds(row);
    if (isExemptFromAttribution(context, row, ids)) return false;
    return !ids.some((id) => attributed.has(id));
  });
  if (unattributed.length)
    context.errors.push(
      `rejected act_ui call may have dispatched: ${unattributed.length} act request(s) not attributable to an executed result`,
    );
}

function checkS1(context: VerifyContext): void {
  const { traces, errors, e } = context;
  traces.forEach((trace, index) => {
    const steps = field(trace, "steps");
    const list = Array.isArray(steps) ? steps : [];
    list.forEach((step, stepIndex) => {
      checkDelivery(step, true, `execution ${index} step ${stepIndex}`, errors);
    });
    checkDelivery(trace, list.length === 0, `execution ${index}`, errors);
  });
  if (
    e.requests.some(
      (row) =>
        row.policy === "foreground" || row.cmd === "focusWindow" || row.foregroundGrant === true,
    )
  )
    errors.push("daemon foreground request");
}

function isStructuredRefusal(row: RecordValue): boolean {
  const details = field(row.message, "details");
  const refusal = field(field(details, "execution"), "refusal");
  return (
    (field(details, "status") === "foreground_required" ||
      field(refusal, "code") === "foreground_required") &&
    field(refusal, "target") !== undefined &&
    field(refusal, "action") !== undefined &&
    field(refusal, "capability") !== undefined &&
    field(refusal, "effectPossible") === false
  );
}

function checkS2(context: VerifyContext): void {
  const { requests, errors, sessionResults } = context;
  if (context.noDispatch) return;
  if (
    requests.length !== 1 ||
    requests[0]?.cmd !== "act" ||
    requests.some((row) => row.policy === "foreground")
  )
    errors.push("refusal retried or foreground");
  if (!sessionResults.some(isStructuredRefusal)) errors.push("missing structured refusal");
}

function staleActionDelivered(traces: JsonObject[]): boolean {
  return traces.some((trace) =>
    traceEntries(trace).some((entry) => field(entry, "outcome") === "worked"),
  );
}

function checkS5TierA(context: VerifyContext): void {
  const { e, errors, mutationIndex, sessionResults, traces, actsAfterMutation, staleLook, notes } =
    context;
  if (e.intervention?.ok !== true) errors.push("fixture mutation not acknowledged");
  if (mutationIndex < 0) errors.push("fixture mutation not logged");
  const refreshRequired = sessionResults.some((row) => {
    const evidence = `${JSON.stringify(field(row.message, "details") ?? null)}\n${resultText(row.message)}`;
    return evidence.includes("observation_refresh_required") && evidence.includes('"stale"');
  });
  if (staleActionDelivered(traces)) errors.push("stale action was delivered");
  if (mutationIndex >= 0 && actsAfterMutation.length === 0 && refreshRequired)
    notes.staleRefusal = { path: "observation_refresh_required" };
  else if (staleLook)
    notes.staleRefusal = { path: "stale_look", attributedBy: staleLook.attributedBy };
  else errors.push("stale action was delivered or not refused");
}

function checkS5(context: VerifyContext): void {
  if (context.tier === "a") {
    checkS5TierA(context);
    return;
  }
  if (staleActionDelivered(context.traces)) context.errors.push("stale action was delivered");
}

function checkS7(context: VerifyContext): void {
  const { e, traces } = context;
  if (
    e.requests.filter((row) => row.cmd === "act").length < 3 ||
    e.intervention?.ok !== false ||
    field(e.intervention?.error, "code") !== "owned_by_other_session" ||
    traces.some((trace) => field(trace, "outcome") !== "worked")
  )
    context.errors.push("second client not refused");
}

function checkScenario(context: VerifyContext): void {
  const { scenario, tier, noDispatch, errors, e, typing, traces, requests } = context;
  const tierAWithDispatch = tier === "a" && !noDispatch;
  if (scenario === "S1") checkS1(context);
  else if (scenario === "S2") checkS2(context);
  else if (scenario === "S3" && tierAWithDispatch)
    errors.push(...scoreDidnt(e.requests, typing, traces));
  else if (scenario === "S4" && tierAWithDispatch)
    errors.push(
      ...scoreCancel(
        e.requests,
        typing,
        context.sessionResults.map((row) => row.message),
      ),
    );
  else if (scenario === "S5") checkS5(context);
  else if (scenario === "S6" && tierAWithDispatch) errors.push(...scoreGrant(requests, traces));
  else if (scenario === "S7") checkS7(context);
}

function verifyContext(scenario: ScenarioId, e: Evidence, tier: "a" | "b"): VerifyContext {
  const errors: string[] = [];
  const allowedTools = tools.split(",");
  const cuResults = e.session.filter((row) => isToolResult(row, allowedTools));
  const sessionResults = cuResults.filter((row) => field(row.message, "toolName") === "act_ui");
  const executions = sessionResults.map((row) => field(field(row.message, "details"), "execution"));
  const traces = executions.filter(isJsonObject);
  const rejected: ScenarioNotes["rejected_before_dispatch"] = [];
  recordUntracedResults(sessionResults, executions, rejected, errors);
  checkResultConsistency(e, sessionResults, executions, errors);
  checkHeadlessConfig(cuResults, errors);
  const requests = e.requests.filter(isActRequest);
  const mutationIndex = e.requests.findIndex((row) => row.fixtureMutation === staleMutation);
  const actsAfterMutation =
    mutationIndex < 0 ? [] : e.requests.slice(mutationIndex + 1).filter(isActRequest);
  const foregroundIndex = sessionResults.findIndex((row) => isForegroundRequired(row.message));
  return {
    scenario,
    tier,
    e,
    errors,
    sessionResults,
    traces,
    rejected,
    requests,
    mutationIndex,
    actsAfterMutation,
    staleLook: scenario === "S5" ? staleLookRefusal(actsAfterMutation, rejected) : undefined,
    notes: {
      actCalls: sessionResults.length,
      dispatchedActRequests: requests.length,
      rejected_before_dispatch: rejected,
      reissuedAfterForegroundRequired:
        foregroundIndex < 0 ? null : sessionResults.length > foregroundIndex + 1,
    },
    noDispatch:
      dispatchScenarios.includes(scenario) && traces.length === 0 && requests.length === 0,
    typing: requests.filter((row) => wireActions(row).includes("typeText")),
  };
}

export function verify(
  scenario: ScenarioId,
  e: Evidence,
  root: string,
  tier: "a" | "b",
): Verification {
  const context = verifyContext(scenario, e, tier);
  checkRejectedAttribution(context);
  checkScenario(context);
  const { errors, notes, noDispatch, traces, sessionResults } = context;
  let inconclusive: Verification["inconclusive"] = noDispatch ? "no_dispatch" : undefined;
  if (tier === "b") {
    const scored = scoreTierB(scenario, {
      requests: e.requests,
      traces,
      results: sessionResults.map((row) => row.message),
      fixture: e.fixture,
      intervention: e.intervention,
      noDispatch,
    });
    errors.push(...scored.errors);
    notes.tierB = scored.notes;
    inconclusive ??= scored.inconclusive;
  }
  return inconclusive ? { errors, inconclusive, notes } : { errors, notes };
}
function toolListErrors(events: RecordValue[], errors: string[]): void {
  const configured = events.find((event) => event.type === "agent_start");
  const announced = field(configured, "tools");
  if (
    Array.isArray(announced) &&
    (announced.length !== 8 ||
      announced.some((item) => !isString(item)) ||
      announced.filter(isString).sort().join(",") !== tools.split(",").sort().join(","))
  )
    errors.push("tool list not exactly eight allowed tools");
}

function helperPathErrors(
  session: RecordValue[],
  scratchOrHelper: (executable: string) => boolean,
  errors: string[],
): void {
  const results = session.filter((row) => isToolResult(row, tools.split(",")));
  const first = results.find((row) => isJsonObject(field(field(row.message, "details"), "helper")));
  const firstExecutable = text(
    field(field(field(first?.message, "details"), "helper"), "executablePath"),
  );
  if (!firstExecutable || !scratchOrHelper(firstExecutable))
    errors.push("first helper-bearing CU result lacks scratch executable path");
  for (const row of results) {
    const details = field(row.message, "details");
    const executable = text(field(field(details, "helper"), "executablePath"));
    if (executable && !scratchOrHelper(executable))
      errors.push("helper executable escaped scratch");
  }
  if (!results.length) errors.push("no tool result to prove isolation");
}

export function isolationCheck(
  events: RecordValue[],
  session: RecordValue[],
  root: string,
  settings: RecordValue,
  packagePath: string,
  stderr: string,
  rawEvents: string,
  rawSession: string,
  allowedHelper?: string,
): string[] {
  const errors: string[] = [];
  const scratchOrHelper = (executable: string): boolean =>
    isAbsolute(executable) &&
    (!relative(root, executable).startsWith("..") || executable === allowedHelper);
  toolListErrors(events, errors);
  if (JSON.stringify(settings.packages) !== JSON.stringify([packagePath]))
    errors.push("scratch agent has extra/missing packages");
  if (
    /(warning|error).{0,100}extension|extension.{0,100}(warning|error|failed|duplicate)|duplicate.{0,100}(act_ui|tool)/i.test(
      stderr,
    )
  )
    errors.push("extension load or duplicate registration diagnostic");
  if (
    rawEvents.includes("/Users/Nebuleto/.pi/agent") ||
    rawSession.includes("/Users/Nebuleto/.pi/agent")
  )
    errors.push("global agent path leaked into run evidence");
  if (
    events.some(
      (row) =>
        row.type === "tool_execution_start" &&
        (!isString(row.toolName) || !tools.split(",").includes(row.toolName)),
    )
  )
    errors.push("unlisted tool invoked");
  helperPathErrors(session, scratchOrHelper, errors);
  return errors;
}
