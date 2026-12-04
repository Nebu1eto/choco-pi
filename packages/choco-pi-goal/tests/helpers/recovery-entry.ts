import assert from "node:assert/strict";
import { bool, compile, obj, oneOf, str, unknown } from "@earendil-works/pi-schema";
import type { RuntimeValue } from "@choco-pi/shared/runtime-values";

import { GOAL_RECOVERY_SYMBOL } from "../../src/recovery-ownership.ts";

type OwnershipLookup = (owner?: string) => RuntimeValue;

export interface PublishedRecoveryEntry {
  readOwnership: OwnershipLookup;
  readers: RuntimeValue;
}

const isRecoveryEntry = compile(
  obj({ recoveryOwnership: unknown(), readers: unknown() }, { open: true }),
).check;

export const isRecoveryOwnership = compile(
  obj(
    {
      owner: str(),
      goalId: str(),
      status: oneOf(["active", "paused"]),
      providerLimitResumeScheduled: bool(),
    },
    { open: true },
  ),
).check;

function isOwnershipLookup(value: RuntimeValue): value is OwnershipLookup {
  return value instanceof Function;
}

export function publishedRecoveryEntry(): PublishedRecoveryEntry | undefined {
  const entry: unknown = Object.getOwnPropertyDescriptor(globalThis, GOAL_RECOVERY_SYMBOL)?.value;
  if (entry === undefined) return undefined;
  assert.ok(isRecoveryEntry(entry));
  const lookup = entry.recoveryOwnership;
  assert.ok(isOwnershipLookup(lookup));
  return {
    readOwnership: (owner) => lookup.call(entry, owner),
    readers: entry.readers,
  };
}
