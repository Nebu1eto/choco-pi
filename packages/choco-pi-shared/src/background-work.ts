import { compile, num, obj, oneOf, str } from "@earendil-works/pi-schema";
import { isRuntimeArray, isRuntimeMap, type RuntimeValue } from "./runtime-values.ts";

const BACKGROUND_WORK_PROTOCOL = "choco-pi:background-work/v1";
export const BACKGROUND_WORK_REGISTRY_KEY = Symbol.for(BACKGROUND_WORK_PROTOCOL);
export const BACKGROUND_WORK_CHANGED_CHANNEL = "choco-pi:background-work/v1/changed";

const BACKGROUND_WORK_KINDS = ["subagent", "workflow", "notification", "shell"] as const;

export type BackgroundWorkKind = (typeof BACKGROUND_WORK_KINDS)[number];

/** One unit of outstanding background work owned by a participant for a root session. */
export interface BackgroundWorkItem {
  kind: BackgroundWorkKind;
  id: string;
  label: string;
  startedAt: number;
}

/** An owner of background work that reports its outstanding items per root session. */
export interface BackgroundWorkParticipant {
  readonly name: string;
  outstanding(rootSessionId: string): readonly BackgroundWorkItem[];
}

/** Payload of `BACKGROUND_WORK_CHANGED_CHANNEL`; consumers re-read the registry for that root. */
export interface BackgroundWorkChanged {
  rootSessionId: string;
}

/** Aggregated outstanding background work for one root session. */
export interface BackgroundWorkSnapshot {
  items: BackgroundWorkItem[];
  total: number;
  counts: Record<BackgroundWorkKind, number>;
  oldestStartedAt: number | null;
}

export const isBackgroundWorkChanged = compile(
  obj({ rootSessionId: str({ minLength: 1 }) }, { open: true }),
).check;

const isBackgroundWorkItem = compile(
  obj(
    {
      kind: oneOf(BACKGROUND_WORK_KINDS),
      id: str({ minLength: 1 }),
      label: str(),
      startedAt: num(),
    },
    { open: true },
  ),
).check;

interface ParticipantCandidate {
  outstanding?: RuntimeValue;
}

type RegistrySlot =
  | { state: "absent" }
  | { state: "registry"; registry: Map<RuntimeValue, RuntimeValue> }
  | { state: "foreign" };

function currentSlot(): RegistrySlot {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, BACKGROUND_WORK_REGISTRY_KEY);
  if (descriptor === undefined) return { state: "absent" };
  if (!("value" in descriptor)) return { state: "foreign" };
  const value: unknown = descriptor.value;
  if (isRuntimeMap(value)) return { state: "registry", registry: value };
  return { state: "foreign" };
}

function currentRegistry(): Map<RuntimeValue, RuntimeValue> | undefined {
  const slot = currentSlot();
  return slot.state === "registry" ? slot.registry : undefined;
}

function ensureRegistry(): Map<RuntimeValue, RuntimeValue> | undefined {
  const slot = currentSlot();
  if (slot.state === "registry") return slot.registry;
  if (slot.state === "foreign") return undefined;
  const registry = new Map<RuntimeValue, RuntimeValue>();
  Object.defineProperty(globalThis, BACKGROUND_WORK_REGISTRY_KEY, {
    configurable: true,
    enumerable: false,
    writable: true,
    value: registry,
  });
  return registry;
}

export function registerBackgroundWorkParticipant(
  participant: BackgroundWorkParticipant,
): () => void {
  const registry = ensureRegistry();
  if (registry === undefined) return () => {};
  const name = participant.name;
  registry.set(name, participant);
  return () => {
    const current = currentRegistry();
    if (current === undefined) return;
    if (current.get(name) === participant) current.delete(name);
    if (current.size === 0) Reflect.deleteProperty(globalThis, BACKGROUND_WORK_REGISTRY_KEY);
  };
}

function participantItems(entry: RuntimeValue, rootSessionId: string): BackgroundWorkItem[] {
  if (entry === null || entry === undefined) return [];
  try {
    const candidate: ParticipantCandidate = entry;
    const probe = candidate.outstanding;
    if (!(probe instanceof Function)) return [];
    const reported: unknown = probe.call(candidate, rootSessionId);
    if (!isRuntimeArray(reported)) return [];
    const items: BackgroundWorkItem[] = [];
    for (const item of reported) {
      if (isBackgroundWorkItem(item)) {
        items.push({ kind: item.kind, id: item.id, label: item.label, startedAt: item.startedAt });
      }
    }
    return items;
  } catch {
    return [];
  }
}

function outstandingItems(rootSessionId: string): BackgroundWorkItem[] {
  const registry = currentRegistry();
  if (registry === undefined) return [];
  return Array.from(registry.values()).flatMap((entry) => participantItems(entry, rootSessionId));
}

export function readBackgroundWork(rootSessionId: string): BackgroundWorkSnapshot {
  const counts = {
    subagent: 0,
    workflow: 0,
    notification: 0,
    shell: 0,
  } satisfies Record<BackgroundWorkKind, number>;
  const items = outstandingItems(rootSessionId);
  let oldestStartedAt: number | null = null;
  for (const item of items) {
    counts[item.kind] += 1;
    if (oldestStartedAt === null || item.startedAt < oldestStartedAt) {
      oldestStartedAt = item.startedAt;
    }
  }
  return { items, total: items.length, counts, oldestStartedAt };
}
