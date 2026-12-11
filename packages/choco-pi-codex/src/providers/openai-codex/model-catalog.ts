import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import type { Api, Model } from "@earendil-works/pi-ai";
import { DEFAULT_CODEX_BASE_URL } from "./constants.ts";

const UNKNOWN_SUBSCRIPTION_COST = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
};

const ADDITIONAL_MODELS: Model<"openai-codex-responses">[] = [
  {
    id: "gpt-6.3-astra",
    name: "GPT-6.3 Astra",
    api: "openai-codex-responses",
    provider: "openai-codex",
    baseUrl: DEFAULT_CODEX_BASE_URL,
    reasoning: true,
    input: ["text", "image"],
    cost: {
      input: 8,
      output: 40,
      cacheRead: 0.4,
      cacheWrite: 10,
      tiers: [{ inputTokensAbove: 272_000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }],
    },
    contextWindow: 272_000,
    maxTokens: 128_000,
    thinkingLevelMap: {
      off: null,
      minimal: "low",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "max",
    },
    compat: {
      supportsOpenAIGrammarTools: true,
      supportsAdditionalTools: true,
      supportsToolSearch: true,
      supportsMidConvoSystemMessages: true,
      supportsMidConvoEffort: true,
    },
    inputLimits: {
      images: { resize: { maxWidth: 2000, maxHeight: 2000, maxBytes: 4_718_592, jpegQuality: 80 } },
    },
  },
  {
    id: "gpt-daybreak-blue-latest",
    name: "Daybreak Blue",
    api: "openai-codex-responses",
    provider: "openai-codex",
    baseUrl: DEFAULT_CODEX_BASE_URL,
    reasoning: true,
    input: ["text", "image"],
    cost: UNKNOWN_SUBSCRIPTION_COST,
    contextWindow: 272_000,
    maxTokens: 128_000,
    thinkingLevelMap: { minimal: "low", xhigh: "xhigh", max: "max" },
    compat: {
      supportsOpenAIGrammarTools: true,
      supportsAdditionalTools: true,
      supportsToolSearch: true,
      supportsMidConvoSystemMessages: true,
    },
  },
  {
    id: "gpt-daybreak-red-latest",
    name: "Daybreak Red",
    api: "openai-codex-responses",
    provider: "openai-codex",
    baseUrl: DEFAULT_CODEX_BASE_URL,
    reasoning: true,
    input: ["text", "image"],
    cost: UNKNOWN_SUBSCRIPTION_COST,
    contextWindow: 372_000,
    maxTokens: 128_000,
    thinkingLevelMap: { minimal: "low", xhigh: "xhigh", max: "max" },
    compat: {
      supportsOpenAIGrammarTools: true,
      supportsAdditionalTools: true,
      supportsToolSearch: true,
      supportsMidConvoSystemMessages: true,
    },
  },
];

export function openAICodexModelsWithDaybreak(): Model<Api>[] {
  const models: Model<Api>[] = getBuiltinModels("openai-codex");
  const existing = new Set(models.map(({ id }) => id));
  return [...models, ...ADDITIONAL_MODELS.filter(({ id }) => !existing.has(id))];
}
