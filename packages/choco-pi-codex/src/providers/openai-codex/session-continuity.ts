import { compile, lit, obj } from "@earendil-works/pi-schema";
import type { CanonicalHistoryDecision, ProtocolValue, ResponsesBody } from "./types.ts";
import { responseInputsEqual } from "./websocket-continuation.ts";
import type { CodexCompactionReplayDecision } from "../../adapter/compaction/diagnostics.ts";

export type CanonicalSessionToken = {
  laneIdentity: symbol;
  requestSequence: number;
};

type CanonicalSessionLane = {
  identity: symbol;
  requestSequence: number;
};

const additionalToolsItemValidator = compile(
  obj({ type: lit("additional_tools") }, { open: true }),
);
const developerItemValidator = compile(obj({ role: lit("developer") }, { open: true }));

type CanonicalSessionState = {
  accountId: string;
  url: string;
  requestBody: ResponsesBody;
  reconstructedRequestInput: readonly ProtocolValue[];
  responseItems: readonly ProtocolValue[];
};

const canonicalSessions = new Map<string, CanonicalSessionState>();
const canonicalSessionLanes = new Map<string, CanonicalSessionLane>();

export const MAX_CANONICAL_SESSIONS = 64;

function refreshRecency<V>(entries: Map<string, V>, sessionId: string): void {
  const value = entries.get(sessionId);
  if (value === undefined) return;
  entries.delete(sessionId);
  entries.set(sessionId, value);
}

function touchCanonicalSession(sessionId: string): void {
  refreshRecency(canonicalSessions, sessionId);
  refreshRecency(canonicalSessionLanes, sessionId);
}

function evictOldest(entries: ReadonlyMap<string, unknown>): void {
  while (entries.size > MAX_CANONICAL_SESSIONS) {
    const oldest = entries.keys().next();
    if (oldest.done === true) return;
    canonicalSessions.delete(oldest.value);
    canonicalSessionLanes.delete(oldest.value);
  }
}

function evictBeyondCapacity(): void {
  evictOldest(canonicalSessions);
  evictOldest(canonicalSessionLanes);
}

function matchesLane(
  state: CanonicalSessionState,
  url: string,
  accountId: string,
  model: string,
): boolean {
  return state.url === url && state.accountId === accountId && state.requestBody.model === model;
}

function materializedInput(state: CanonicalSessionState): ProtocolValue[] {
  return [...state.requestBody.input, ...state.responseItems];
}

function responsesLiteRequestPrefixLength(input: readonly ProtocolValue[]): number {
  if (!additionalToolsItemValidator.check(input[0])) return 0;
  return developerItemValidator.check(input[1]) ? 2 : 1;
}

interface CanonicalReplayResult {
  input?: ProtocolValue[] | undefined;
  decision: CanonicalHistoryDecision;
}

function canonicalReplayDecision(
  state: CanonicalSessionState,
  preparedInput: readonly ProtocolValue[],
  requestPrefixLength = 0,
): CanonicalHistoryDecision {
  const reconstructedRequestInput = state.reconstructedRequestInput.slice(requestPrefixLength);
  const minimumInputLength = reconstructedRequestInput.length + state.responseItems.length;
  if (preparedInput.length < minimumInputLength) {
    return "input_shorter_than_baseline";
  }
  if (
    !responseInputsEqual(
      preparedInput.slice(0, reconstructedRequestInput.length),
      reconstructedRequestInput,
    )
  ) {
    return "request_prefix_mismatch";
  }
  if (
    !responseInputsEqual(
      preparedInput.slice(reconstructedRequestInput.length, minimumInputLength),
      state.responseItems,
    )
  ) {
    return "response_prefix_mismatch";
  }
  return "validated";
}

function replayCanonicalInput(
  state: CanonicalSessionState,
  preparedInput: readonly ProtocolValue[],
  requestPrefixLength = 0,
): CanonicalReplayResult {
  const decision = canonicalReplayDecision(state, preparedInput, requestPrefixLength);
  if (decision !== "validated") return { decision };
  const baselineLength =
    state.reconstructedRequestInput.length - requestPrefixLength + state.responseItems.length;
  return {
    input: [
      ...structuredClone(materializedInput(state)),
      ...structuredClone(preparedInput.slice(baselineLength)),
    ],
    decision,
  };
}

export function recordCanonicalSessionResponse(args: {
  sessionId?: string | undefined;
  url: string;
  accountId: string;
  requestBody: ResponsesBody;
  reconstructedRequestBody?: ResponsesBody | undefined;
  responseItems: readonly ProtocolValue[];
  token?: CanonicalSessionToken | undefined;
}): void {
  if (!args.sessionId) return;
  if (args.token && !canonicalSessionTokenMatches(args.sessionId, args.token)) return;
  canonicalSessions.delete(args.sessionId);
  canonicalSessions.set(args.sessionId, {
    accountId: args.accountId,
    url: args.url,
    requestBody: structuredClone(args.requestBody),
    reconstructedRequestInput: structuredClone(
      (args.reconstructedRequestBody ?? args.requestBody).input,
    ),
    responseItems: structuredClone(args.responseItems),
  });
  refreshRecency(canonicalSessionLanes, args.sessionId);
  evictBeyondCapacity();
}

export function captureCanonicalSessionToken(
  sessionId: string | undefined,
): CanonicalSessionToken | undefined {
  if (!sessionId) return undefined;
  let lane = canonicalSessionLanes.get(sessionId);
  if (lane) {
    refreshRecency(canonicalSessionLanes, sessionId);
  } else {
    lane = { identity: Symbol(), requestSequence: 0 };
    canonicalSessionLanes.set(sessionId, lane);
  }
  refreshRecency(canonicalSessions, sessionId);
  evictBeyondCapacity();
  lane.requestSequence++;
  return {
    laneIdentity: lane.identity,
    requestSequence: lane.requestSequence,
  };
}

function canonicalSessionTokenMatches(sessionId: string, token: CanonicalSessionToken): boolean {
  const lane = canonicalSessionLanes.get(sessionId);
  return lane?.identity === token.laneIdentity && token.requestSequence === lane.requestSequence;
}

export function validateCanonicalSessionRequest(
  sessionId: string | undefined,
  url: string,
  accountId: string,
  preparedBody: ResponsesBody,
): CanonicalHistoryDecision | undefined {
  if (!sessionId) return undefined;
  const state = canonicalSessions.get(sessionId);
  if (!state) return undefined;
  if (!matchesLane(state, url, accountId, preparedBody.model)) {
    return "identity_mismatch";
  }

  touchCanonicalSession(sessionId);
  return canonicalReplayDecision(state, preparedBody.input);
}

export function canonicalCompactionPromptInput(
  sessionId: string,
  model: string,
  identity?: { url: string; accountId: string },
  reconstructedInput?: readonly ProtocolValue[],
): ProtocolValue[] | undefined {
  return resolveCanonicalCompactionPromptInput(sessionId, model, identity, reconstructedInput)
    .input;
}

export function preflightCanonicalCompactionState(
  sessionId: string,
  model: string,
  identity: { readonly url: string; readonly accountId: string },
): "no_state" | "model_mismatch" | "identity_mismatch" | undefined {
  const state = canonicalSessions.get(sessionId);
  if (!state) return "no_state";
  if (state.requestBody.model !== model) return "model_mismatch";
  if (state.url !== identity.url || state.accountId !== identity.accountId)
    return "identity_mismatch";
  touchCanonicalSession(sessionId);
  return undefined;
}

interface CanonicalCompactionPromptResult {
  input?: ProtocolValue[] | undefined;
  decision: CodexCompactionReplayDecision;
}

export function resolveCanonicalCompactionPromptInput(
  sessionId: string,
  model: string,
  identity?: { url: string; accountId: string },
  reconstructedInput?: readonly ProtocolValue[],
): CanonicalCompactionPromptResult {
  const state = canonicalSessions.get(sessionId);
  if (!state) return { decision: "no_state" };
  if (state.requestBody.model !== model) return { decision: "model_mismatch" };
  if (identity && (state.url !== identity.url || state.accountId !== identity.accountId))
    return { decision: "identity_mismatch" };
  touchCanonicalSession(sessionId);
  if (!reconstructedInput)
    return { input: structuredClone(materializedInput(state)), decision: "validated" };
  const replay = replayCanonicalInput(
    state,
    reconstructedInput,
    responsesLiteRequestPrefixLength(state.reconstructedRequestInput),
  );
  const result: CanonicalCompactionPromptResult = {
    decision: replay.decision === "compaction" ? "validated" : replay.decision,
  };
  if (replay.input) result.input = replay.input;
  return result;
}

export type CanonicalCompactionPrefixDecision =
  | Exclude<CodexCompactionReplayDecision, "not_applicable">
  | "empty_cut";

interface CanonicalCompactionPrefixResult {
  input?: ProtocolValue[] | undefined;
  decision: CanonicalCompactionPrefixDecision;
}

function replayCanonicalPrefix(
  state: CanonicalSessionState,
  preparedInput: readonly ProtocolValue[],
): CanonicalCompactionPrefixResult {
  const canonical = materializedInput(state);
  const requestPrefixLength = responsesLiteRequestPrefixLength(state.requestBody.input);
  const requestEnd = state.requestBody.input.length;
  for (const [index, item] of preparedInput.entries()) {
    const canonicalIndex = requestPrefixLength + index;
    if (!responseInputsEqual([item], canonical.slice(canonicalIndex, canonicalIndex + 1))) {
      return {
        decision:
          canonicalIndex < requestEnd ? "request_prefix_mismatch" : "response_prefix_mismatch",
      };
    }
  }
  return {
    input: structuredClone(canonical.slice(0, requestPrefixLength + preparedInput.length)),
    decision: "validated",
  };
}

export function resolveCanonicalCompactionPrefixInput(
  sessionId: string,
  model: string,
  identity: { url: string; accountId: string },
  reconstructedInput: readonly ProtocolValue[],
): CanonicalCompactionPrefixResult {
  const state = canonicalSessions.get(sessionId);
  if (!state) return { decision: "no_state" };
  if (state.requestBody.model !== model) return { decision: "model_mismatch" };
  if (state.url !== identity.url || state.accountId !== identity.accountId)
    return { decision: "identity_mismatch" };
  touchCanonicalSession(sessionId);
  if (reconstructedInput.length === 0) return { decision: "empty_cut" };
  const requestPrefixLength = responsesLiteRequestPrefixLength(state.reconstructedRequestInput);
  const baselineLength =
    state.reconstructedRequestInput.length - requestPrefixLength + state.responseItems.length;
  if (reconstructedInput.length < baselineLength)
    return replayCanonicalPrefix(state, reconstructedInput);
  const replay = replayCanonicalInput(state, reconstructedInput, requestPrefixLength);
  const result: CanonicalCompactionPrefixResult = {
    decision: replay.decision === "compaction" ? "validated" : replay.decision,
  };
  if (replay.input) result.input = replay.input;
  return result;
}

export function canonicalCompactionRequestBody(
  sessionId: string,
  model: string,
  identity: { url: string; accountId: string },
): ResponsesBody | undefined {
  const state = canonicalSessions.get(sessionId);
  if (!state || !matchesLane(state, identity.url, identity.accountId, model)) return undefined;
  touchCanonicalSession(sessionId);
  const body = structuredClone({ ...state.requestBody, input: [] });
  delete body.previous_response_id;
  return body;
}

export function clearCanonicalSessions(sessionId?: string): void {
  if (sessionId) {
    canonicalSessions.delete(sessionId);
    canonicalSessionLanes.delete(sessionId);
    return;
  }
  canonicalSessions.clear();
  canonicalSessionLanes.clear();
}
