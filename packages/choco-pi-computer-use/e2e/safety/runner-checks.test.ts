import assert from "node:assert/strict";
import test from "node:test";
import type { JsonObject } from "../../src/json.ts";
import { decodeSuccessfulLook } from "./runner-checks.ts";

function lookReply(overrides: JsonObject = {}, window: JsonObject = {}): JsonObject {
  return {
    ok: true,
    result: {
      lookId: "look-1",
      outline: { role: "AXWindow" },
      window: { framePoints: { x: 1, y: 2, w: 300, h: 200 }, ...window },
      image: { width: 600, height: 400 },
      ...overrides,
    },
  };
}

test("a successful look decodes its id, outline, frame and image size", () => {
  assert.deepEqual(decodeSuccessfulLook(lookReply({}, { scaleFactor: 2 })), {
    lookId: "look-1",
    outline: { role: "AXWindow" },
    frame: { x: 1, y: 2, w: 300, h: 200 },
    scaleFactor: 2,
    imageWidth: 600,
    imageHeight: 400,
  });
  assert.equal(decodeSuccessfulLook(lookReply())?.scaleFactor, undefined);
});

test("a failed, incomplete or frameless look reply is not a look", () => {
  assert.equal(decodeSuccessfulLook({ ...lookReply(), ok: false }), undefined);
  assert.equal(decodeSuccessfulLook(lookReply({ lookId: 7 })), undefined);
  assert.equal(decodeSuccessfulLook(lookReply({ outline: "flat" })), undefined);
  assert.equal(decodeSuccessfulLook(lookReply({ image: { width: 600 } })), undefined);
  assert.equal(decodeSuccessfulLook(lookReply({}, { framePoints: { x: 1 } })), undefined);
});
