import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parseJsonValue } from "@choco-pi/shared/json";
import { compile, map, unknown, type Validator } from "@earendil-works/pi-schema";

const GoldenSnapshotFile = compile(map(unknown()));

/** Reads a recorded golden JSON file and asserts that it has the shape the test expects. */
export async function readGolden<Recorded>(
  url: URL,
  validator: Validator<Recorded>,
): Promise<Recorded> {
  const parsed = parseJsonValue(await readFile(url, "utf8"));
  assert.ok(validator.check(parsed), `${url.pathname} does not match its recorded shape`);
  return parsed;
}

/**
 * Reads a golden JSON object that maps scenario names to recorded values and returns each value
 * serialized as compact JSON, the form characterization scenarios compare against.
 */
export async function readGoldenSnapshots(url: URL): Promise<ReadonlyMap<string, string>> {
  const recorded = await readGolden(url, GoldenSnapshotFile);
  return new Map(Object.entries(recorded).map(([name, value]) => [name, JSON.stringify(value)]));
}
