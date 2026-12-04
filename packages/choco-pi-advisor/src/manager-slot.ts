import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isFunction, isObject, type RuntimeValue } from "@choco-pi/shared/runtime-values";
import type { AdvisorEffort } from "./settings.ts";

export interface AdvisorSpawnOptions {
  description: string;
  model: Model<Api>;
  thinkingLevel: AdvisorEffort;
  isBackground: false;
  signal: AbortSignal | undefined;
  onTextDelta: (delta: string, fullText: string) => void;
}
export interface AdvisorRecord {
  promise: Promise<unknown>;
  result?: string;
  status?: string;
  error?: string;
}
export interface AdvisorManager {
  spawnInternal(
    pi: ExtensionAPI,
    ctx: ExtensionContext,
    type: string,
    prompt: string,
    options: AdvisorSpawnOptions,
  ): string;
  getRecord(id: string): AdvisorRecord | undefined;
  disposeSettledRecord?: (id: string) => boolean;
}

function isAdvisorManager(value: RuntimeValue): value is AdvisorManager {
  return (
    isObject(value) &&
    value !== null &&
    "spawnInternal" in value &&
    isFunction(value.spawnInternal) &&
    "getRecord" in value &&
    isFunction(value.getRecord)
  );
}

export function resolveAdvisorManager(): AdvisorManager | undefined {
  const candidate: unknown = Object.getOwnPropertyDescriptor(
    globalThis,
    Symbol.for("pi-subagents:manager"),
  )?.value;
  return isAdvisorManager(candidate) ? candidate : undefined;
}
