import assert from "node:assert/strict";
import test from "node:test";
import { raceToCompletion } from "../clients/lsp/aggregation.ts";
import { elapsedMs, fastestAttempt } from "./timing-support.ts";

function after<T>(ms: number, value: T): Promise<T> {
  return new Promise((resolve) => {
    setTimeout(() => {
      resolve(value);
    }, ms);
  });
}

function rejectAfter(ms: number): Promise<string> {
  return new Promise((_, reject) => {
    setTimeout(() => {
      reject(new Error("x"));
    }, ms);
  });
}

const never = (): Promise<string> => new Promise(() => {});
const anyResult = (results: string[]): boolean => results.length > 0;
const noneComplete = (): boolean => false;

test("raceToCompletion resolves once every promise settles", async () => {
  const results = await raceToCompletion(
    [after(5, "a"), rejectAfter(10), after(15, "c")],
    noneComplete,
    { timeoutMs: 1000 },
  );
  assert.deepEqual(results, ["a", "c"]);
});

test("raceToCompletion returns the partial set at the overall timeout", async () => {
  const results = await raceToCompletion([after(5, "a"), never()], noneComplete, { timeoutMs: 60 });
  assert.deepEqual(results, ["a"]);
});

test("raceToCompletion finalizes on the first satisfying result without grace", async () => {
  const results = await raceToCompletion([after(5, "a"), after(200, "b")], anyResult, {
    timeoutMs: 1000,
  });
  assert.deepEqual(results, ["a"]);
});

test("raceToCompletion keeps collecting during the grace window", async () => {
  const results = await raceToCompletion(
    [after(5, "a"), after(30, "b"), after(400, "c")],
    anyResult,
    { timeoutMs: 1000, graceMs: 120 },
  );
  assert.deepEqual(results, ["a", "b"]);
});

test("raceToCompletion bounds auxiliary grace by the largest pending budget", async () => {
  const results = await raceToCompletion(
    [after(5, "primary"), after(400, "slow-aux"), after(30, "fast-aux")],
    noneComplete,
    {
      timeoutMs: 1000,
      auxGraceMs: 600,
      descriptors: [
        { role: "primary" },
        { role: "auxiliary", budgetMs: 120 },
        { role: "auxiliary", budgetMs: 60 },
      ],
    },
  );
  assert.deepEqual(results, ["primary", "fast-aux"]);
});

test("raceToCompletion waits for every primary before auxiliary grace", async () => {
  const results = await raceToCompletion(
    [after(5, "p1"), after(60, "p2"), after(500, "aux")],
    anyResult,
    {
      timeoutMs: 1000,
      auxGraceMs: 60,
      descriptors: [{ role: "primary" }, { role: "primary" }, { role: "auxiliary" }],
    },
  );
  assert.deepEqual(results, ["p1", "p2"]);
});

test("raceToCompletion finalizes at once when auxiliary grace is zero", async () => {
  const fastest = await fastestAttempt(300, () =>
    elapsedMs(async () => {
      const results = await raceToCompletion([after(5, "p"), never()], noneComplete, {
        timeoutMs: 1000,
        auxGraceMs: 0,
        descriptors: [{ role: "primary" }, { role: "auxiliary" }],
      });
      assert.deepEqual(results, ["p"]);
    }),
  );
  assert.ok(fastest < 300);
});
