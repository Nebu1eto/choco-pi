import assert from "node:assert/strict";
import { test } from "node:test";
import { assertNever } from "../src/exhaustiveness.ts";

type Signal = { color: "red" } | { color: "green" };
type Mode = "read";

function escapedSignal(): Signal {
  const signals: Signal[] = [];
  const widened: (Signal | { color: "amber" })[] = signals;
  widened.push({ color: "amber" });
  return signals[0] ?? { color: "red" };
}

function escapedMode(): Mode {
  const modes: Mode[] = [];
  const widened: (Mode | bigint)[] = modes;
  widened.push(7n);
  return modes[0] ?? "read";
}

function describeSignal(signal: Signal, subject?: string): string {
  switch (signal.color) {
    case "red":
      return "stop";
    case "green":
      return "go";
    default:
      return assertNever(signal, subject);
  }
}

function describeMode(mode: Mode): string {
  if (mode === "read") {
    return "reading";
  }
  return assertNever(mode, "mode");
}

test("assertNever reports an escaped variant without a subject as an unhandled variant", () => {
  assert.throws(() => describeSignal(escapedSignal()), {
    message: 'Unhandled variant: {"color":"amber"}',
  });
});

test("assertNever names the subject when the caller provides one", () => {
  assert.throws(() => describeSignal(escapedSignal(), "memory scope"), {
    message: 'Unexpected memory scope: {"color":"amber"}',
  });
});

test("assertNever still throws its own error for a value JSON cannot serialize", () => {
  assert.throws(() => describeMode(escapedMode()), {
    message: "Unexpected mode: [object BigInt]",
  });
});
