import { ModelRuntime, type ModelRegistry } from "@earendil-works/pi-coding-agent";

export function parentModelRuntime(registry: ModelRegistry): ModelRuntime | undefined {
  const runtime: unknown = Object.getOwnPropertyDescriptor(registry, "runtime")?.value;
  return runtime instanceof ModelRuntime ? runtime : undefined;
}
