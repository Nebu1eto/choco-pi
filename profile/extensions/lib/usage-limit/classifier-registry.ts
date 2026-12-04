import { readGlobalSlot } from "@choco-pi/shared/symbols";
import { writeGlobalSlot } from "../global-slots.ts";
import {
  isFunction,
  isRuntimeRecord,
  isNumber,
  isRuntimeMap,
  isString,
  type RuntimeValue,
} from "../runtime-values.ts";
import type { UsageLimitClassification } from "../usage-limit-contract.ts";

export const USAGE_LIMIT_CLASSIFIER_REGISTRY_SYMBOL = Symbol.for(
  "choco-pi:usage-limit-classifiers/v1",
);

export type UsageLimitClassifierInput = {
  provider: string;
  modelId: string;
  errorMessage: string;
  now: number;
};

export type UsageLimitClassifier = {
  id: string;
  providers: readonly string[];
  priority: number;
  beforeBilling?: boolean;
  classify: (input: UsageLimitClassifierInput) => UsageLimitClassification | null | undefined;
};

function isUsageLimitClassifier(value: RuntimeValue): value is UsageLimitClassifier {
  return (
    isRuntimeRecord(value) &&
    isString(value.id) &&
    Array.isArray(value.providers) &&
    isNumber(value.priority) &&
    isFunction(value.classify)
  );
}

function isClassifierMap(value: RuntimeValue): value is Map<string, UsageLimitClassifier> {
  if (!isRuntimeMap(value)) return false;
  for (const [id, classifier] of value) {
    if (!isString(id) || !isUsageLimitClassifier(classifier)) return false;
  }
  return true;
}

function getRegistryMap(): Map<string, UsageLimitClassifier> {
  const existing = readGlobalSlot(USAGE_LIMIT_CLASSIFIER_REGISTRY_SYMBOL);
  if (existing === undefined) {
    const map = new Map<string, UsageLimitClassifier>();
    writeGlobalSlot(USAGE_LIMIT_CLASSIFIER_REGISTRY_SYMBOL, map);
    return map;
  }
  if (!isClassifierMap(existing)) {
    throw new TypeError(
      "Usage-limit classifier registry slot must be a Map<string, UsageLimitClassifier>.",
    );
  }
  return existing;
}

export function registerUsageLimitClassifier(classifier: UsageLimitClassifier): () => void {
  const registry = getRegistryMap();
  registry.set(classifier.id, classifier);
  return () => {
    if (registry.get(classifier.id) === classifier) {
      registry.delete(classifier.id);
    }
  };
}

export function getUsageLimitClassifiers(): readonly UsageLimitClassifier[] {
  const indexed = [...getRegistryMap().values()].map((classifier, index) => ({
    classifier,
    index,
  }));
  indexed.sort((a, b) => a.classifier.priority - b.classifier.priority || a.index - b.index);
  return indexed.map((entry) => entry.classifier);
}
