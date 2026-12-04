import assert from "node:assert/strict";
import test from "node:test";
import {
  decodeHelperActResult,
  decodeHelperEnvelope,
  decodeRefusalEvidence,
  overlayRefusalEvidence,
} from "../src/platform/helper-contracts.ts";

test("decodes a typeText act result committed through the selected-text editor", () => {
  const result = decodeHelperActResult("act", {
    outcome: "worked",
    performed: {
      delivery: "ax",
      grounding: "description",
      textEntry: "selected_text",
      focused: true,
      deltaSource: "snapshot",
    },
    evidence: { valueChanged: true, valueMatches: true, value: "hello" },
    frontmostBefore: 501,
    frontmostAfter: 501,
  });
  assert.equal(result.outcome, "worked");
  assert.equal(result.performed?.textEntry, "selected_text");
});

test("decodes a setText act result whose selected-text commit was unavailable", () => {
  const result = decodeHelperActResult("act", {
    outcome: "unknown",
    performed: {
      delivery: "ax",
      grounding: "description",
      textCommit: "value",
      textCommitUnavailable: "selected_text_failed_-25205",
      deltaSource: "cg-poll",
    },
    evidence: { value: "hello", valueWriteOnly: true, valueMatches: true },
  });
  assert.equal(result.performed?.textCommit, "value");
  assert.equal(result.performed?.textCommitUnavailable, "selected_text_failed_-25205");
});

test("decodes a stopped actBatch result with a failed step and an app focus delta", () => {
  const result = decodeHelperActResult("actBatch", {
    outcome: "didnt",
    performed: { transaction: true, actionCount: 2, deltaSource: "events" },
    steps: [
      { outcome: "worked", performed: { delivery: "pid", grounding: "coordinates" } },
      {
        outcome: "didnt",
        error: {
          code: "foreground_required",
          message: "Pid-targeted pointer input produced no observable change",
          effectPossible: false,
          evidence: {
            deliveryUsed: "pid_pointer",
            pidPointerAttempted: true,
            pixelCheck: "compared",
          },
        },
      },
    ],
    stoppedAt: 1,
    rootDelta: [{ change: "focused", kind: "app", title: "Finder", pid: 312 }],
  });
  assert.equal(result.stoppedAt, 1);
  assert.equal(result.steps?.[1]?.error?.code, "foreground_required");
  assert.equal(result.rootDelta?.[0]?.kind, "app");
});

test("a partial outcome is an interruption result, not an act result", () => {
  assert.throws(
    () => decodeHelperActResult("act", { outcome: "partial", stoppedAt: 0, charactersSent: 3 }),
    /Helper act returned an invalid result\./,
  );
});

const FULL_REFUSAL_EVIDENCE = {
  pidPointerAttempted: true,
  observableChange: false,
  deliveryUsed: "pid_pointer",
  pixelCheck: "compared",
  pixelChange: false,
  pixelChangeOutsideTarget: false,
  frontmostChangedElsewhere: true,
  frontmostChangedTo: 77,
  extendedDelivery: "used",
  keyWindowAcquired: false,
  observedWindowResolved: true,
};

test("a step error and a command error keep the same refusal evidence", () => {
  const step = decodeHelperActResult("act", {
    outcome: "didnt",
    error: { code: "foreground_required", evidence: FULL_REFUSAL_EVIDENCE },
  });
  const envelope = decodeHelperEnvelope({
    ok: false,
    error: { code: "foreground_required", evidence: FULL_REFUSAL_EVIDENCE },
  });
  assert.deepEqual(step.error?.evidence, FULL_REFUSAL_EVIDENCE);
  assert.deepEqual(decodeRefusalEvidence(envelope?.error?.evidence), FULL_REFUSAL_EVIDENCE);
});

test("a command error survives malformed optional fields and drops only those fields", () => {
  const envelope = decodeHelperEnvelope({
    ok: false,
    error: { message: 7, code: "foreground_required", inputSent: "yes", effectPossible: false },
  });
  assert.deepEqual(envelope?.error, { code: "foreground_required", effectPossible: false });
  assert.deepEqual(decodeRefusalEvidence({ pixelCheck: "compared", pixelChange: "maybe" }), {
    pixelCheck: "compared",
  });
  assert.equal(decodeRefusalEvidence({ pixelChange: "maybe" }), undefined);
  assert.equal(decodeHelperEnvelope({ ok: false, error: "boom" }), undefined);
  assert.equal(decodeHelperEnvelope({ ok: "false" }), undefined);
});

test("error-level delivery fields fill only the evidence the helper left out", () => {
  const overlay = {
    extendedDelivery: "used",
    keyWindowAcquired: true,
    observedWindowResolved: false,
  };
  assert.deepEqual(overlayRefusalEvidence({ keyWindowAcquired: false }, overlay), {
    keyWindowAcquired: false,
    extendedDelivery: "used",
    observedWindowResolved: false,
  });
  assert.deepEqual(overlayRefusalEvidence(undefined, {}), {});
});
