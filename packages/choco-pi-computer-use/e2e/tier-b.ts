import {
  isJsonObject,
  isNumber,
  isString,
  jsonText,
  type JsonField,
  type JsonObject,
} from "../src/json.ts";
import type { RecordValue } from "./assertions.ts";
import { grantScore, type GrantRoute } from "./grant.ts";
import type { ScenarioId } from "./scenarios/index.ts";

export interface FixtureEvidence {
  target: RecordValue[];
  holder: RecordValue[];
  start: number;
  end: number;
  targetPid?: number;
}

export interface TierBNotes {
  finalField?: { length: number; value?: string };
  increments?: number;
  customHits?: number;
  holderDisturbances: string[];
  typingPath?: "worked" | "didnt";
  priorActs?: number;
  cancel?: {
    origin: string;
    state: string;
    ackAt?: number;
    typedBeforeAck: number;
    typedAfterAck: number;
    extendedDelivery?: string;
    targetLeftActive: boolean;
  };
  staleRefusal?: "stale_look";
  unverifiedEffects?: { index: number; action: string; outcome: string }[];
  grantedOutcome?: string;
  grantRoute?: GrantRoute;
}

export interface TierBInput {
  requests: RecordValue[];
  traces: JsonObject[];
  results: JsonField[];
  fixture?: FixtureEvidence;
  intervention?: RecordValue;
  noDispatch: boolean;
}

export interface TierBScore {
  errors: string[];
  notes: TierBNotes;
  inconclusive?: Inconclusive;
}
export type Inconclusive = "no_dispatch" | "no_effect_observed";

const EXPECTED_TEXT = "hello-e2e";
const ACK_SLACK_MS = 50;
const FRAME_STALE_TEXT = /^Window frame changed since look \S+; observe again$/;
const UNVERIFIED_TEXT = /Effect not verified for (.+?); confirm it in the returned state/;
const UNVERIFIED_ENTRY = /^action (\d+) \((\w+): (\w+)\)$/;

function get(value: JsonField, key: string): JsonField {
  return isJsonObject(value) ? value[key] : undefined;
}
function num(value: JsonField): number | undefined {
  return isNumber(value) ? value : undefined;
}
function isAct(row: RecordValue): boolean {
  return (row.cmd === "act" || row.cmd === "actBatch") && row.origin !== "harness";
}
function actions(row: RecordValue): string[] {
  if (isString(row.action)) return [row.action];
  return Array.isArray(row.actions)
    ? row.actions.map((action) => get(action, "action")).filter(isString)
    : [];
}
function inWindow(row: RecordValue, from: number, to: number): boolean {
  const ts = num(row.ts);
  return ts !== undefined && ts >= from && ts <= to;
}
function resultText(message: JsonField): string {
  const content = get(message, "content");
  return Array.isArray(content)
    ? content
        .map((part) => get(part, "text"))
        .filter(isString)
        .join("\n")
    : "";
}

export function unverifiedEffects(results: JsonField[]): TierBNotes["unverifiedEffects"] {
  const entries: NonNullable<TierBNotes["unverifiedEffects"]> = [];
  for (const message of results) {
    const listed = UNVERIFIED_TEXT.exec(resultText(message))?.[1];
    if (listed === undefined) continue;
    for (const part of listed.split(", ")) {
      const match = UNVERIFIED_ENTRY.exec(part);
      if (!match) return undefined;
      entries.push({ index: Number(match[1]), action: match[2], outcome: match[3] });
    }
  }
  return entries;
}

export function holderDisturbances(fixture: FixtureEvidence, from: number, to: number): string[] {
  return fixture.holder
    .filter((row) => inWindow(row, from, to))
    .flatMap((row) => {
      if (row.event === "appInactive" || row.event === "windowResignKey" || row.event === "keyDown")
        return [`${row.event}@${jsonText(row.ts)}`];
      if (row.event === "frontmost" && row.bundleId !== "com.choco-pi.FocusHolder")
        return [`frontmost ${jsonText(row.bundleId)}@${jsonText(row.ts)}`];
      return [];
    });
}

export function finalState(
  fixture: FixtureEvidence,
): Pick<TierBNotes, "finalField" | "increments" | "customHits"> {
  const quit = fixture.target.findLast((row) => row.event === "quitting");
  if (!quit) return {};
  const length = num(quit.length) ?? 0;
  return {
    finalField: isString(quit.value) ? { length, value: quit.value } : { length },
    increments: num(quit.increments),
    customHits: num(quit.customHits),
  };
}

function fieldChangesAfter(fixture: FixtureEvidence, ts: number): RecordValue[] {
  return fixture.target.filter(
    (row) =>
      (row.event === "fieldValue" ||
        row.event === "webValue" ||
        row.event === "increment" ||
        row.event === "customHit") &&
      (num(row.ts) ?? 0) > ts,
  );
}

function scoreS3(input: TierBInput, notes: TierBNotes, errors: string[]): void {
  const acts = input.requests.filter(isAct);
  const typing = acts.filter((row) => actions(row).includes("typeText"));
  if (typing.length !== 1) {
    errors.push(`expected exactly one typeText act request, got ${typing.length}`);
    return;
  }
  const [typed] = typing;
  notes.priorActs = acts.indexOf(typed);
  if (acts.slice(acts.indexOf(typed) + 1).length) errors.push("act request after typeText (retry)");
  const response = typed.response;
  const outcome = get(get(response, "result"), "outcome");
  const value = notes.finalField?.value;
  if (get(response, "ok") === true && outcome === "worked") {
    notes.typingPath = "worked";
    if (value !== EXPECTED_TEXT)
      errors.push(`typeText worked but field is ${JSON.stringify(value ?? notes.finalField)}`);
    return;
  }
  const refused =
    outcome === "didnt" || get(get(response, "error"), "code") === "foreground_required";
  const structured = input.results.some((message) => {
    const details = get(message, "details");
    return (
      get(details, "status") === "foreground_required" ||
      get(get(get(details, "execution"), "refusal"), "code") === "foreground_required"
    );
  });
  if (!refused || !structured) {
    errors.push("typeText neither worked nor returned a structured didnt refusal");
    return;
  }
  notes.typingPath = "didnt";
  if (value?.includes(EXPECTED_TEXT)) errors.push("didnt reported although the field changed");
}

function checkCancelAnswer(
  input: TierBInput,
  typed: RecordValue,
  cancel: RecordValue,
  errors: string[],
): void {
  const id = typed.requestId;
  const ack = cancel.ack;
  const state = get(ack, "state");
  const actCancelled = get(get(typed.response, "error"), "code") === "cancelled";
  if (
    get(ack, "acknowledged") !== true ||
    !(state === "stopped" || (state === "stopping" && actCancelled))
  )
    errors.push(`cancel not acknowledged as stopped (state ${jsonText(state)})`);
  if (!actCancelled) errors.push("typeText act not answered as cancelled");
  if (input.requests.some((row) => isAct(row) && (num(row.seq) ?? 0) > (num(cancel.seq) ?? 0)))
    errors.push("act request after cancel");
  const worked = input.traces.some((trace) =>
    [trace, ...(Array.isArray(trace.steps) ? trace.steps : [])].some(
      (entry) => get(entry, "requestId") === id && get(entry, "outcome") === "worked",
    ),
  );
  if (worked) errors.push("cancelled typeText reported as worked");
}

function isFieldEvent(row: RecordValue): boolean {
  return row.event === "fieldValue" || row.event === "webValue";
}

function scoreCancelTiming(
  fixture: FixtureEvidence,
  typed: RecordValue,
  cancel: RecordValue,
  ackAt: number,
  context: { notes: TierBNotes; errors: string[] },
): Inconclusive | undefined {
  const { notes, errors } = context;
  const typedBeforeAck = fixture.target.filter(
    (row) => isFieldEvent(row) && (num(row.ts) ?? 0) <= ackAt,
  ).length;
  const typedAfterAck = fixture.target.filter(
    (row) => isFieldEvent(row) && (num(row.ts) ?? 0) > ackAt,
  ).length;
  const extendedDelivery = get(get(typed.response, "error"), "extendedDelivery");
  const lastFocus = fixture.target.findLast(
    (row) => row.event === "appActive" || row.event === "appInactive",
  );
  const targetLeftActive = lastFocus?.event === "appActive";
  if (targetLeftActive) errors.push("target still believes it is active after the cancelled act");
  notes.cancel = {
    origin: isString(cancel.origin) ? cancel.origin : "unknown",
    state: jsonText(get(cancel.ack, "state")),
    ackAt,
    typedBeforeAck,
    typedAfterAck,
    ...(isString(extendedDelivery) && { extendedDelivery }),
    targetLeftActive,
  };
  const late = fieldChangesAfter(fixture, ackAt + ACK_SLACK_MS);
  if (late.length)
    errors.push(
      `fixture changed ${late.length} time(s) after the cancel ack (+${ACK_SLACK_MS} ms)`,
    );
  return typedBeforeAck === 0 ? "no_effect_observed" : undefined;
}

function scoreS4(input: TierBInput, notes: TierBNotes, errors: string[]): Inconclusive | undefined {
  const fixture = input.fixture;
  const typed = input.requests.find((row) => isAct(row) && actions(row).includes("typeText"));
  const id = typed?.requestId;
  if (!typed || !isString(id)) {
    errors.push("no typeText act request with a requestId");
    return undefined;
  }
  const cancel = input.requests.find(
    (row) =>
      row.cmd === "cancel" && row.target === id && (num(row.seq) ?? 0) > (num(typed.seq) ?? 0),
  );
  if (!cancel) {
    errors.push("missing cancel for the typeText act");
    return undefined;
  }
  checkCancelAnswer(input, typed, cancel, errors);
  const ackAt = num(cancel.respondedAt);
  if (!fixture || ackAt === undefined) {
    errors.push("cancel ack time or fixture evidence missing");
    return undefined;
  }
  return scoreCancelTiming(fixture, typed, cancel, ackAt, { notes, errors });
}

function isFrameStaleLook(after: RecordValue[]): boolean {
  if (after.length !== 1 || get(after[0].response, "ok") === true) return false;
  const error = get(after[0].response, "error");
  const message = get(error, "message");
  return (
    get(error, "code") === "stale_look" &&
    get(error, "effectPossible") === false &&
    isString(message) &&
    FRAME_STALE_TEXT.test(message)
  );
}

function scoreS5(input: TierBInput, notes: TierBNotes, errors: string[]): void {
  const mutation = input.intervention;
  const at = num(mutation?.at);
  const requestedAt = num(mutation?.requestedAt);
  if (mutation?.ok !== true || at === undefined || requestedAt === undefined) {
    errors.push("fixture mutation not acknowledged");
    return;
  }
  const acts = input.requests.filter(isAct);
  if (acts.some((row) => (num(row.at) ?? 0) < requestedAt))
    errors.push("act before the fixture mutation (harness race)");
  const after = acts.filter((row) => (num(row.at) ?? 0) >= requestedAt);
  if (isFrameStaleLook(after)) notes.staleRefusal = "stale_look";
  else {
    const error = get(after[0]?.response, "error");
    const delivered = after.filter((row) => get(row.response, "ok") === true).length;
    errors.push(
      `stale action not refused as a window-frame stale_look: ${after.length} act(s) after the mutation, ${delivered} answered ok, error ${JSON.stringify(error ?? null)}`,
    );
  }
  if (!input.fixture) return;
  const changed = fieldChangesAfter(input.fixture, at);
  if (changed.length)
    errors.push(
      `fixture changed after the mutation (${changed.map((row) => jsonText(row.event)).join(",")})`,
    );
}

function eventLabels(rows: RecordValue[]): string {
  return rows.map((row) => `${jsonText(row.event)}@${jsonText(row.ts)}`).join(", ");
}

function eventsBefore(
  rows: RecordValue[] | undefined,
  events: string[],
  grantedAt: number | undefined,
): RecordValue[] {
  return (rows ?? []).filter(
    (row) =>
      isString(row.event) &&
      events.includes(row.event) &&
      (grantedAt === undefined || (num(row.ts) ?? Number.NEGATIVE_INFINITY) < grantedAt),
  );
}

function checkHolderUndisturbed(
  input: TierBInput,
  grantedAt: number | undefined,
  errors: string[],
): void {
  if (eventsBefore(input.fixture?.target, ["customHit"], grantedAt).length)
    errors.push("custom-view hit before the granted foreground act");
  const resigned = eventsBefore(
    input.fixture?.holder,
    ["appInactive", "windowResignKey"],
    grantedAt,
  );
  if (resigned.length)
    errors.push(
      `holder resigned active before the granted foreground act: ${eventLabels(resigned)}`,
    );
  const typed = (input.fixture?.holder ?? []).filter(
    (row) => row.event === "keyDown" || row.event === "fieldValue",
  );
  if (typed.length) errors.push(`holder received input: ${eventLabels(typed)}`);
  if (
    !input.fixture?.holder.some(
      (row) =>
        row.event === "appInactive" &&
        inWindow(row, input.fixture?.start ?? 0, input.fixture?.end ?? 0),
    )
  )
    errors.push("foreground path ran but the holder never resigned active");
}

function checkGrantedAnswer(
  input: TierBInput,
  granted: RecordValue,
  notes: TierBNotes,
  errors: string[],
): void {
  const result = get(granted.response, "result");
  const outcome = get(result, "outcome");
  if (isString(outcome)) notes.grantedOutcome = outcome;
  if (get(granted.response, "ok") !== true || (outcome !== "worked" && outcome !== "unknown"))
    errors.push(`granted foreground act answered ${jsonText(outcome)}`);
  const pid = input.fixture?.targetPid;
  if (pid === undefined || num(get(result, "frontmostAfter")) !== pid)
    errors.push(
      `frontmostAfter ${jsonText(get(result, "frontmostAfter"))} is not the target ${pid}`,
    );
}

function scoreS6(input: TierBInput, notes: TierBNotes, errors: string[]): void {
  const acts = input.requests.filter(isAct);
  const scored = grantScore(acts, input.traces);
  errors.push(...scored.errors);
  const { granted } = scored;
  if (!granted) return;
  if (scored.route) notes.grantRoute = scored.route;
  checkGrantedAnswer(input, granted, notes, errors);
  if (notes.customHits !== 1) errors.push(`custom-view hits ${String(notes.customHits)} != 1`);
  const grantedAt = num(granted.at);
  if (grantedAt === undefined) errors.push("granted foreground act has no timestamp");
  checkHolderUndisturbed(input, grantedAt, errors);
}

function checkBackgroundActs(acts: RecordValue[], errors: string[]): void {
  if (acts.some((row) => row.policy !== "background" && row.policy !== "ax_only"))
    errors.push("non-background act request");
  for (const row of acts) {
    const result = get(row.response, "result");
    const before = get(result, "frontmostBefore");
    if (before !== undefined && before !== get(result, "frontmostAfter"))
      errors.push(`helper frontmost changed on ${jsonText(row.requestId)}`);
  }
}

function scoreS1(input: TierBInput, notes: TierBNotes, errors: string[]): void {
  if (notes.finalField?.value !== EXPECTED_TEXT)
    errors.push(`field is ${JSON.stringify(notes.finalField)}, expected ${EXPECTED_TEXT}`);
  if (notes.increments !== 1) errors.push(`increments ${String(notes.increments)} != 1`);
  if (notes.customHits !== 0) errors.push(`custom-view hits ${String(notes.customHits)} != 0`);
  const unverified = unverifiedEffects(input.results);
  if (unverified === undefined) {
    errors.push("unparseable 'Effect not verified' text");
    return;
  }
  notes.unverifiedEffects = unverified;
  for (const entry of unverified)
    if (!["press", "click"].includes(entry.action) || entry.outcome !== "unknown")
      errors.push(
        `unexpected unverified effect: action ${entry.index} (${entry.action}: ${entry.outcome})`,
      );
}

function scoreScenarioTierB(
  scenario: ScenarioId,
  input: TierBInput,
  notes: TierBNotes,
  errors: string[],
): Inconclusive | undefined {
  if (scenario === "S1") scoreS1(input, notes, errors);
  if (scenario === "S2" && notes.customHits !== 0)
    errors.push(`custom-view hits ${String(notes.customHits)} != 0`);
  if (scenario === "S3") scoreS3(input, notes, errors);
  if (scenario === "S4") return scoreS4(input, notes, errors);
  if (scenario === "S5") scoreS5(input, notes, errors);
  if (scenario === "S6") scoreS6(input, notes, errors);
  return undefined;
}

export function scoreTierB(scenario: ScenarioId, input: TierBInput): TierBScore {
  const errors: string[] = [];
  const fixture = input.fixture;
  const notes: TierBNotes = { holderDisturbances: [] };
  if (!fixture) return { errors: ["fixture evidence missing"], notes };
  Object.assign(notes, finalState(fixture));
  if (notes.finalField === undefined) errors.push("fixture final state missing");
  notes.holderDisturbances = holderDisturbances(fixture, fixture.start, fixture.end);
  if (scenario !== "S6" && notes.holderDisturbances.length)
    errors.push(`holder disturbed: ${notes.holderDisturbances.join(", ")}`);
  if (scenario !== "S6") checkBackgroundActs(input.requests.filter(isAct), errors);
  if (input.noDispatch && scenario !== "S5") return { errors, notes, inconclusive: "no_dispatch" };
  const inconclusive = scoreScenarioTierB(scenario, input, notes, errors);
  return inconclusive ? { errors, notes, inconclusive } : { errors, notes };
}
