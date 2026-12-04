import { compile, obj, unknown } from "@earendil-works/pi-schema";
import type { RuntimeValue } from "@choco-pi/shared/runtime-values";

const SUBAGENTS_MANAGER_KEY = Symbol.for("pi-subagents:manager");

const matchesChildSessionRegistry = compile(
  obj({ isChildSessionId: unknown() }, { open: true }),
).check;

function isChildSessionProbe(value: RuntimeValue): value is (sessionId: string) => RuntimeValue {
  return value instanceof Function;
}

export function isRegisteredChildSession(sessionId: string): boolean {
  const entry: unknown = Object.getOwnPropertyDescriptor(globalThis, SUBAGENTS_MANAGER_KEY)?.value;
  if (!matchesChildSessionRegistry(entry)) return false;
  const probe = entry.isChildSessionId;
  if (!isChildSessionProbe(probe)) return false;
  return probe.call(entry, sessionId) === true;
}
