import assert from "node:assert/strict";
import test from "node:test";
import { readGoldenSnapshots } from "../../../tests/helpers/golden.ts";
import { requestScenarios } from "./responses-request-scenarios.ts";

const goldens = await readGoldenSnapshots(
  new URL("./responses-request-characterization.golden.json", import.meta.url),
);

for (const [name, snapshot] of Object.entries(requestScenarios)) {
  test(`request characterization: ${name}`, () => {
    assert.equal(snapshot(), goldens.get(name));
  });
}
