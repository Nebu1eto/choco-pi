import assert from "node:assert/strict";
import test from "node:test";
import { resolveModel } from "../profile/extensions/lib/session-bridge/sessions.ts";
import { makeExtensionContext, modelRegistryWith, testModel } from "./helpers/host-fixtures.ts";

test("a new session without a model argument uses the active model even when the registry no longer lists it", () => {
  const active = testModel("unregistered-provider", "active-model");
  const ctx = makeExtensionContext({ model: active, modelRegistry: modelRegistryWith([]) });

  assert.equal(resolveModel(ctx), active);
});

test("a new session without a model argument and no active model is refused", () => {
  const ctx = makeExtensionContext({ model: undefined, modelRegistry: modelRegistryWith([]) });

  assert.throws(() => resolveModel(ctx), /No current model is available/);
});
