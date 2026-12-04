import {
  arr,
  bool,
  compile,
  lit,
  num,
  obj,
  oneOf,
  opt,
  recursive,
  str,
  unknown,
  type Properties,
  type StaticObject,
} from "@earendil-works/pi-schema";
import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import { isJsonObject, type JsonField, type JsonObject, type JsonValue } from "../json.ts";
import type {
  HelperActResult,
  HelperClaimResult,
  HelperFrontmostResponse,
  HelperRefusalEvidence,
  PlatformDiagnostics,
  PlatformFocusWindowResult,
  PlatformReadTextResponse,
  PlatformWaitForResponse,
} from "./types.ts";

const pointSchema = obj({ x: num(), y: num() }, { open: true });
const extendedDeliveryStatusSchema = oneOf(["used", "unavailable", "not_applicable"]);

const pointerRestoreSchema = obj(
  {
    lastPosted: pointSchema,
    restored: bool(),
    reason: opt(
      oneOf(["start_unknown", "pointer_unreadable", "user_moved", "not_moved", "warp_failed"]),
    ),
    start: opt(pointSchema),
    found: opt(pointSchema),
    after: opt(pointSchema),
  },
  { open: true },
);

const actPerformedSchema = obj(
  {
    grounding: opt(oneOf(["description", "coordinates", "keyboard-events", "focus"])),
    delivery: opt(oneOf(["ax", "hid", "pid"])),
    verification: opt(lit("caller_required")),
    refound: opt(bool()),
    deltaSource: opt(oneOf(["snapshot", "cg-poll", "events"])),
    selectionGrounding: opt(oneOf(["ax", "keyboard"])),
    transaction: opt(bool()),
    actionCount: opt(num()),
    activated: opt(bool()),
    raised: opt(bool()),
    focused: opt(bool()),
    destinationWindow: opt(oneOf(["verified", "unverified"])),
    extendedDelivery: opt(extendedDeliveryStatusSchema),
    extendedDeliveryReason: opt(str()),
    textEntry: opt(oneOf(["characters", "selected_text"])),
    textCommit: opt(oneOf(["selected_text", "value"])),
    textCommitUnavailable: opt(str()),
    focusResolution: opt(lit("ax_focused_element")),
    keyDestination: opt(oneOf(["verified", "single_window"])),
    pointerRestore: opt(pointerRestoreSchema),
    offSpace: opt(bool()),
  },
  { open: true },
);

const refusalOverlayFields = {
  extendedDelivery: opt(str()),
  keyWindowAcquired: opt(bool()),
  observedWindowResolved: opt(bool()),
};

const refusalEvidenceFields = {
  pidPointerAttempted: opt(bool()),
  observableChange: opt(bool()),
  deliveryUsed: opt(str()),
  pixelCheck: opt(str()),
  pixelChange: opt(bool()),
  pixelChangeOutsideTarget: opt(bool()),
  frontmostChangedElsewhere: opt(bool()),
  frontmostChangedTo: opt(num()),
  ...refusalOverlayFields,
};

const destinationFields = {
  inputSent: opt(bool()),
  activationAttempted: opt(bool()),
  charactersSent: opt(num()),
  destinationReason: opt(str()),
};

const helperErrorFields = {
  message: opt(str()),
  code: opt(str()),
  effectPossible: opt(bool()),
  activeRequests: opt(num()),
  evidence: opt(unknown()),
  ...destinationFields,
  frontmostPid: opt(num()),
  frontmostBefore: opt(num()),
  frontmostAfter: opt(num()),
  blockedPid: opt(num()),
  blockedApp: opt(str()),
  blockedBundleId: opt(str()),
  blockMatch: opt(str()),
  ...refusalOverlayFields,
  extendedDeliveryReason: opt(str()),
};

export type HelperErrorDetails = StaticObject<typeof helperErrorFields>;
export type RefusalEvidenceOverlay = StaticObject<typeof refusalOverlayFields>;

export interface HelperResponseEnvelope {
  ok: boolean;
  result?: JsonValue;
  error?: HelperErrorDetails;
}

function fieldTolerantDecoder<Fields extends Properties>(
  fields: Fields,
): (value: JsonField) => StaticObject<Fields> | undefined {
  const isComplete = compile(obj(fields, { open: true })).check;
  const fieldChecks = Object.entries(fields).map(([key, field]) => ({
    key,
    fits: compile(obj({ [key]: field }, { open: true })).check,
  }));
  return (value) => {
    if (!isJsonObject(value)) return undefined;
    const kept: JsonObject = {};
    for (const { key, fits } of fieldChecks) {
      if (Object.hasOwn(value, key) && fits(value)) kept[key] = value[key];
    }
    return isComplete(kept) ? kept : undefined;
  };
}

const decodeHelperErrorDetails = fieldTolerantDecoder(helperErrorFields);
const decodeRefusalEvidenceFields = fieldTolerantDecoder(refusalEvidenceFields);

export function decodeHelperEnvelope(value: RuntimeValue): HelperResponseEnvelope | undefined {
  if (!isJsonObject(value)) return undefined;
  const { ok, result } = value;
  if (ok === true) return { ok, result };
  if (ok !== false) return undefined;
  const error = decodeHelperErrorDetails(value.error);
  return error ? { ok, result, error } : undefined;
}

export function decodeRefusalEvidence(value: RuntimeValue): HelperRefusalEvidence | undefined {
  const evidence = isJsonObject(value) ? decodeRefusalEvidenceFields(value) : undefined;
  return evidence && Object.keys(evidence).length > 0 ? evidence : undefined;
}

export function overlayRefusalEvidence(
  evidence: HelperRefusalEvidence | undefined,
  overlay: RefusalEvidenceOverlay,
): HelperRefusalEvidence {
  const merged: HelperRefusalEvidence = { ...evidence };
  if (merged.extendedDelivery === undefined && overlay.extendedDelivery !== undefined)
    merged.extendedDelivery = overlay.extendedDelivery;
  if (merged.keyWindowAcquired === undefined && overlay.keyWindowAcquired !== undefined)
    merged.keyWindowAcquired = overlay.keyWindowAcquired;
  if (merged.observedWindowResolved === undefined && overlay.observedWindowResolved !== undefined)
    merged.observedWindowResolved = overlay.observedWindowResolved;
  return merged;
}

const actStepErrorSchema = obj(
  {
    code: opt(str()),
    message: opt(str()),
    whatIsThere: opt(unknown()),
    effectPossible: opt(bool()),
    evidence: opt(obj(refusalEvidenceFields, { open: true })),
    ...destinationFields,
    ...refusalOverlayFields,
    extendedDeliveryReason: opt(str()),
  },
  { open: true },
);

const actEvidenceSchema = obj(
  {
    valueWriteOnly: opt(unknown()),
    pidPointerAttempted: opt(unknown()),
    extendedDelivery: opt(unknown()),
    extendedDeliveryEnding: opt(unknown()),
    observableChange: opt(unknown()),
  },
  { open: true },
);

const rootDeltaSchema = obj(
  {
    change: oneOf(["appeared", "closed", "focused"]),
    kind: oneOf(["window", "menu", "sheet", "popover", "dialog", "app"]),
    ref: opt(str()),
    title: opt(str()),
    pid: num(),
    isModal: opt(bool()),
    metadata: opt(obj({ sheetCount: opt(unknown()), source: opt(unknown()) }, { open: true })),
  },
  { open: true },
);

const actResultSchema = recursive<HelperActResult>("HelperActResult", (actResult) =>
  obj(
    {
      outcome: oneOf(["worked", "didnt", "unknown"]),
      performed: opt(actPerformedSchema),
      evidence: opt(actEvidenceSchema),
      error: opt(actStepErrorSchema),
      rootDelta: opt(arr(rootDeltaSchema)),
      steps: opt(arr(actResult)),
      stoppedAt: opt(num()),
      frontmostBefore: opt(num()),
      frontmostAfter: opt(num()),
    },
    { open: true },
  ),
);

const focusWindowResultSchema = obj(
  {
    focused: bool(),
    alreadyFocused: opt(bool()),
    setMain: opt(bool()),
    setFocused: opt(bool()),
    raised: opt(bool()),
    reason: opt(oneOf(["window_not_found", "focus_failed"])),
  },
  { open: true },
);

const readTextResponseSchema = obj(
  { text: str(), offset: num(), limit: num(), totalChars: num(), hasMore: bool() },
  { open: true },
);

const waitForResponseSchema = obj(
  {
    found: bool(),
    gone: opt(bool()),
    timedOut: opt(bool()),
    nodeCount: opt(num()),
    reason: opt(lit("window_not_found")),
    target: opt(unknown()),
  },
  { open: true },
);

const frontmostResponseSchema = obj(
  {
    appName: str(),
    pid: num(),
    bundleId: opt(str()),
    windowSource: oneOf(["focused", "main", "unknown"]),
    windowTitle: opt(str()),
    windowRef: opt(str()),
    windowId: opt(num()),
  },
  { open: true },
);

const isHelperActResult = compile(actResultSchema).check;
const isFocusWindowResult = compile(focusWindowResultSchema).check;
const isReadTextResponse = compile(readTextResponseSchema).check;
const isWaitForResponse = compile(waitForResponseSchema).check;
const isFrontmostResponse = compile(frontmostResponseSchema).check;

function decodeHelperResult<Result>(
  cmd: string,
  value: JsonField,
  isExpected: (candidate: RuntimeValue) => candidate is Result,
): Result {
  if (isExpected(value)) return value;
  throw new Error(`Helper ${cmd} returned an invalid result.`);
}

export function decodeHelperActResult(cmd: string, value: JsonField): HelperActResult {
  return decodeHelperResult(cmd, value, isHelperActResult);
}

export function decodeFocusWindowResult(value: JsonField): PlatformFocusWindowResult {
  return decodeHelperResult("focusWindow", value, isFocusWindowResult);
}

export function decodeReadTextResponse(cmd: string, value: JsonField): PlatformReadTextResponse {
  return decodeHelperResult(cmd, value, isReadTextResponse);
}

export function decodeWaitForResponse(cmd: string, value: JsonField): PlatformWaitForResponse {
  return decodeHelperResult(cmd, value, isWaitForResponse);
}

export function decodeFrontmostResponse(value: JsonField): HelperFrontmostResponse {
  return decodeHelperResult("getFrontmost", value, isFrontmostResponse);
}

const platformDiagnosticsSchema = obj(
  {
    protocolVersion: num(),
    architectureVersion: opt(num()),
    invariants: opt(arr(str())),
    pid: num(),
    parentPid: opt(num()),
    parentAppName: opt(str()),
    parentBundleId: opt(str()),
    parentPath: opt(str()),
    executablePath: opt(str()),
    startedAt: opt(num()),
    os: opt(str()),
    arch: opt(str()),
    accessibility: opt(bool()),
    screenRecording: opt(bool()),
    extendedDelivery: opt(obj({ available: bool(), reason: opt(str()) }, { open: true })),
    offSpace: opt(
      obj({ available: bool(), discoveryAvailable: bool(), reason: opt(str()) }, { open: true }),
    ),
  },
  { open: true },
);

const claimResultSchema = obj(
  {
    claimed: bool(),
    owner: opt(obj({ id: str(), generation: num() }, { open: true })),
    ttlMs: opt(num()),
  },
  { open: true },
);

const isPlatformDiagnostics = compile(platformDiagnosticsSchema).check;
const isHelperClaimResult = compile(claimResultSchema).check;

export function decodePlatformDiagnostics(value: JsonField): PlatformDiagnostics {
  return decodeHelperResult("diagnostics", value, isPlatformDiagnostics);
}

export function decodeHelperClaimResult(value: JsonField): HelperClaimResult {
  return decodeHelperResult("claim", value, isHelperClaimResult);
}
