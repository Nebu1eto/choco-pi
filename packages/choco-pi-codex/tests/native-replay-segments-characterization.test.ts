import assert from "node:assert/strict";
import test from "node:test";
import { parseJsonValue } from "@choco-pi/shared/json";
import {
  arr,
  compile,
  lit,
  map,
  num,
  obj,
  opt,
  str,
  union,
  unknown,
  type Static,
} from "@earendil-works/pi-schema";
import { readGolden } from "../../../tests/helpers/golden.ts";
import { replayScenarios } from "./native-replay-segments-scenarios.ts";

const OPEN = { open: true } as const;
const replayOutcomeSchema = union([
  obj(
    {
      ok: lit(true),
      segments: obj(
        {
          boundaryIndex: num(),
          firstKeptEntryIndex: num(),
          instructions: unknown(),
          compactedWindow: unknown(),
          replayInput: arr(unknown()),
        },
        OPEN,
      ),
    },
    OPEN,
  ),
  obj({ ok: lit(false), reason: str(), parity: opt(unknown()) }, OPEN),
]);
const ReplayOutcome = compile(replayOutcomeSchema);
const RecordedReplays = compile(map(replayOutcomeSchema));

function observable(recorded: Static<typeof replayOutcomeSchema>) {
  if (!recorded.ok) return { ok: false, reason: recorded.reason, parity: recorded.parity };
  const { boundaryIndex, firstKeptEntryIndex, instructions, compactedWindow, replayInput } =
    recorded.segments;
  return {
    ok: true,
    boundaryIndex,
    firstKeptEntryIndex,
    instructions,
    compactedWindow,
    replayInput,
  };
}

const goldens = await readGolden(
  new URL("./native-replay-segments-characterization.golden.json", import.meta.url),
  RecordedReplays,
);

for (const scenario of replayScenarios) {
  test(`native replay characterization: ${scenario.name}`, () => {
    const golden = goldens[scenario.name];
    assert.ok(golden !== undefined, "the scenario has a recorded outcome");
    const actual = parseJsonValue(JSON.stringify(scenario.run()));
    assert.ok(ReplayOutcome.check(actual), "the replay outcome has the recorded shape");
    assert.deepEqual(observable(actual), observable(golden));
  });
}
