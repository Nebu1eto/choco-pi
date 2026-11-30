/**
 * Allowlist of Mistral models whose compatibility shims were evaluated against the live API.
 * Every Mistral-specific adjustment checks this gate first so that no other provider or model,
 * including unevaluated Mistral models, changes behavior.
 */

export const MISTRAL_PROVIDER = "mistral";

export type MistralFeature = "overflow" | "tool_hints" | "turn_limit";

const LARGE_4 = ["mistral-large-latest", "mistral-large-4"] as const;
const MEDIUM_3_5 = [
  "mistral-medium-latest",
  "mistral-medium-2604",
  "magistral-medium-latest",
] as const;
const SMALL_2603 = ["mistral-small-latest", "mistral-small-2603"] as const;

export const MISTRAL_TARGETS = {
  overflow: new Set<string>([...LARGE_4, ...MEDIUM_3_5, ...SMALL_2603]),
  tool_hints: new Set<string>([...MEDIUM_3_5, ...SMALL_2603]),
  turn_limit: new Set<string>([...MEDIUM_3_5, ...SMALL_2603]),
} satisfies Readonly<Record<MistralFeature, ReadonlySet<string>>>;

/** Model identity as seen on a Pi model object or on an assistant message (`provider`, `model`). */
export interface MistralModelRef {
  readonly provider?: string;
  readonly id?: string;
}

/** True only for provider `mistral` and an exact allowlisted ID; anything missing fails closed. */
export function isMistralTarget(
  model: MistralModelRef | null | undefined,
  feature: MistralFeature,
): boolean {
  if (model?.provider !== MISTRAL_PROVIDER || model.id === undefined) return false;
  return MISTRAL_TARGETS[feature].has(model.id);
}
