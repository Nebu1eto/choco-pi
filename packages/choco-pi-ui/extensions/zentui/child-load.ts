import { compile, obj, unknown } from "@earendil-works/pi-schema";

const SUBAGENTS_MANAGER_KEY = Symbol.for("pi-subagents:manager");

type RegistryCandidate = {} | null | undefined;

type ChildContextRegistry = { isChildSessionContext: () => RegistryCandidate };

const matchesChildContextRegistry = compile(
  obj({ isChildSessionContext: unknown() }, { open: true }),
).check;

function isChildContextRegistry(entry: RegistryCandidate): entry is ChildContextRegistry {
  return matchesChildContextRegistry(entry) && entry.isChildSessionContext instanceof Function;
}

export function inSubagentChildLoad(): boolean {
  const entry: unknown = Object.getOwnPropertyDescriptor(globalThis, SUBAGENTS_MANAGER_KEY)?.value;
  if (!isChildContextRegistry(entry)) return false;
  return entry.isChildSessionContext() === true;
}
