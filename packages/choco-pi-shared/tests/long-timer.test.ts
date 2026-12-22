import assert from "node:assert/strict";
import { mock, test, type TestContext } from "node:test";
import { MAX_TIMER_DELAY_MS, setLongInterval, setLongTimeout } from "../src/long-timer.ts";

const DAY_MS = 86_400_000;
const PERIOD_MS = 30 * DAY_MS;

function useMockClock(context: TestContext): void {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
}

function advance(context: TestContext, ms: number): void {
  for (let left = ms; left > 0; left -= MAX_TIMER_DELAY_MS) {
    context.mock.timers.tick(Math.min(left, MAX_TIMER_DELAY_MS));
  }
}

test("a 30-day timeout fires once, at 30 days", (context) => {
  useMockClock(context);
  const callback = mock.fn();
  setLongTimeout(callback, PERIOD_MS);
  context.mock.timers.tick(1);
  assert.equal(callback.mock.callCount(), 0);
  context.mock.timers.tick(MAX_TIMER_DELAY_MS - 1);
  assert.equal(callback.mock.callCount(), 0);
  advance(context, PERIOD_MS - MAX_TIMER_DELAY_MS - 1);
  assert.equal(callback.mock.callCount(), 0);
  context.mock.timers.tick(1);
  assert.equal(callback.mock.callCount(), 1);
  advance(context, 2 * PERIOD_MS);
  assert.equal(callback.mock.callCount(), 1);
});

test("a 30-day interval fires once per period", (context) => {
  useMockClock(context);
  const callback = mock.fn();
  const timer = setLongInterval(callback, PERIOD_MS);
  for (let period = 1; period <= 3; period++) {
    advance(context, PERIOD_MS - 1);
    assert.equal(callback.mock.callCount(), period - 1);
    context.mock.timers.tick(1);
    assert.equal(callback.mock.callCount(), period);
  }
  timer.cancel();
  advance(context, 2 * PERIOD_MS);
  assert.equal(callback.mock.callCount(), 3);
});

test("a late interval wake fires once and keeps its phase", (context) => {
  useMockClock(context);
  const callback = mock.fn();
  setLongInterval(callback, 1_000);
  context.mock.timers.setTime(5_500);
  context.mock.timers.tick(0);
  assert.equal(callback.mock.callCount(), 1);
  context.mock.timers.tick(499);
  assert.equal(callback.mock.callCount(), 1);
  context.mock.timers.tick(1);
  assert.equal(callback.mock.callCount(), 2);
});

test("cancel after a re-arm prevents the fire and may be repeated", (context) => {
  useMockClock(context);
  const callback = mock.fn();
  const timer = setLongTimeout(callback, PERIOD_MS);
  context.mock.timers.tick(MAX_TIMER_DELAY_MS);
  timer.cancel();
  timer.cancel();
  advance(context, PERIOD_MS);
  assert.equal(callback.mock.callCount(), 0);
});

test("unref applies to every re-armed chunk", (context) => {
  useMockClock(context);
  const mockedSetTimeout = globalThis.setTimeout;
  const unrefs: Array<ReturnType<typeof mock.method>> = [];
  context.mock.method(globalThis, "setTimeout", (callback: () => void, delayMs: number) => {
    const handle = mockedSetTimeout(callback, delayMs);
    unrefs.push(mock.method(handle, "unref"));
    return handle;
  });
  setLongTimeout(() => {}, PERIOD_MS).unref();
  context.mock.timers.tick(MAX_TIMER_DELAY_MS);
  assert.deepEqual(
    unrefs.map((unref) => unref.mock.callCount()),
    [1, 1],
  );
});

test("invalid delays are rejected", () => {
  for (const delayMs of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => setLongTimeout(() => {}, delayMs), RangeError);
    assert.throws(() => setLongInterval(() => {}, delayMs), RangeError);
  }
});
