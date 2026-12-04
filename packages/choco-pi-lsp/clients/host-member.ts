import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isFunction } from "@choco-pi/shared/runtime-values";
import type { LspBoundaryValue } from "./runtime-guards.ts";

export function readHostMember(host: ExtensionAPI, property: PropertyKey): LspBoundaryValue {
  let owner: object | null = host;
  while (owner !== null) {
    const descriptor = Reflect.getOwnPropertyDescriptor(owner, property);
    const getter: LspBoundaryValue = descriptor?.get;
    if (isFunction(getter)) return getter.call(host);
    if (descriptor) {
      const value: LspBoundaryValue = descriptor.value;
      return value;
    }
    owner = Reflect.getPrototypeOf(owner);
  }
  return undefined;
}
