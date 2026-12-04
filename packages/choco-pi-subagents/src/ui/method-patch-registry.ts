import type { RuntimeValue } from "@choco-pi/shared/runtime-values";

export const SUBAGENT_METHOD_PATCH_REGISTRY = Symbol.for(
  "choco-pi-subagents.method-patch-registry",
);

type PatchAdapter =
  | "focused-conversation-render"
  | "focused-conversation-mouse"
  | "focused-editor-input"
  | "background-program-status";
type PatchMethod = "render" | "handleInput" | "handleMouse" | "setProgramStatus";
type Method = (this: RuntimeValue, ...args: RuntimeValue[]) => RuntimeValue;

export type PatchInvocation = {
  predecessor: Method;
  receiver: RuntimeValue;
  args: RuntimeValue[];
};

type PatchBehavior = (invocation: PatchInvocation) => RuntimeValue;

type PatchRecord = {
  method: PatchMethod;
  predecessor: Method;
  predecessorDescriptor?: PropertyDescriptor;
  wrapper: Method;
  behavior?: PatchBehavior;
};

type PatchRegistry = Map<PatchAdapter, PatchRecord>;
type MethodPatchHost = {
  readonly [Name in PatchMethod]?: RuntimeValue;
} & {
  readonly [SUBAGENT_METHOD_PATCH_REGISTRY]?: RuntimeValue;
};

function isMethod(value: RuntimeValue): value is Method {
  return value instanceof Function;
}

function isPatchRegistry(value: RuntimeValue): value is PatchRegistry {
  return value instanceof Map;
}

export function callPredecessor(
  predecessor: Method,
  receiver: RuntimeValue,
  args: RuntimeValue[],
): RuntimeValue {
  const result: unknown = Function.prototype.apply.call(predecessor, receiver, args);
  return result;
}

function registryFor(target: MethodPatchHost): PatchRegistry {
  const existing = target[SUBAGENT_METHOD_PATCH_REGISTRY];
  if (isPatchRegistry(existing)) return existing;
  const registry: PatchRegistry = new Map();
  Object.defineProperty(target, SUBAGENT_METHOD_PATCH_REGISTRY, {
    value: registry,
    configurable: true,
  });
  return registry;
}

function installWrapper(target: MethodPatchHost, record: PatchRecord): void {
  const descriptor = record.predecessorDescriptor;
  if (descriptor && "value" in descriptor) {
    Object.defineProperty(target, record.method, { ...descriptor, value: record.wrapper });
    return;
  }
  Object.defineProperty(target, record.method, {
    value: record.wrapper,
    writable: true,
    enumerable: descriptor?.enumerable ?? false,
    configurable: true,
  });
}

export function installMethodPatch(
  target: MethodPatchHost,
  method: PatchMethod,
  adapter: PatchAdapter,
  behavior: PatchBehavior,
): () => void {
  const registry = registryFor(target);
  const predecessor = target[method];
  if (!isMethod(predecessor)) {
    if (registry.size === 0) Reflect.deleteProperty(target, SUBAGENT_METHOD_PATCH_REGISTRY);
    throw new TypeError(`Cannot patch ${method}: predecessor is not a function`);
  }

  const record: PatchRecord = {
    method,
    predecessor,
    predecessorDescriptor: Object.getOwnPropertyDescriptor(target, method),
    wrapper: () => undefined,
    behavior,
  };
  record.wrapper = function subagentMethodPatch(
    this: RuntimeValue,
    ...args: RuntimeValue[]
  ): RuntimeValue {
    const active = record.behavior;
    return active
      ? active({ predecessor: record.predecessor, receiver: this, args })
      : callPredecessor(record.predecessor, this, args);
  };

  installWrapper(target, record);
  registry.set(adapter, record);

  let cleaned = false;
  return () => {
    if (cleaned) return;
    cleaned = true;
    record.behavior = undefined;
    if (registry.get(adapter) !== record) return;

    if (target[method] === record.wrapper) {
      if (record.predecessorDescriptor) {
        Object.defineProperty(target, method, record.predecessorDescriptor);
      } else {
        Reflect.deleteProperty(target, method);
      }
    }
    registry.delete(adapter);
    if (registry.size === 0) Reflect.deleteProperty(target, SUBAGENT_METHOD_PATCH_REGISTRY);
  };
}
