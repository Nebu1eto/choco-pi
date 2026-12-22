import { describe, expect, it } from "vitest";
import { isSyntheticModelsResponse, type SyntheticApiModel } from "../../src/client/types";
import {
  buildSyntheticProviderModels,
  buildSyntheticProviderModelsFromApi,
  buildSyntheticProviderModelsFromStore,
  parseApiPrice,
  SYNTHETIC_MODELS,
} from "./models";

interface Discrepancy {
  model: string;
  field: string;
  hardcoded: unknown;
  api: unknown;
}

const LOW_HIDDEN_MODEL_IDS = new Set(["hf:zai-org/GLM-5.3-Flash", "hf:zai-org/GLM-5.3"]);

async function fetchApiModels(): Promise<SyntheticApiModel[]> {
  const response = await fetch("https://api.synthetic.new/openai/v1/models", {
    headers: {
      Referer: "https://github.com/aliou/pi-synthetic",
    },
  });

  if (!response.ok) {
    throw new Error(`API request failed: ${response.status} ${response.statusText}`);
  }

  const data: unknown = await response.json();
  if (!isSyntheticModelsResponse(data)) {
    throw new Error("API returned an invalid models response");
  }
  return data.data ?? [];
}

type HardcodedModel = (typeof SYNTHETIC_MODELS)[number];
type ModelCheck = (api: SyntheticApiModel, hardcoded: HardcodedModel) => Discrepancy[];

const EFFORT_LEVELS = [
  ["off", "none"],
  ["minimal", "minimal"],
  ["low", "low"],
  ["medium", "medium"],
  ["high", "high"],
  ["xhigh", "xhigh"],
  ["max", "max"],
] as const;

type ApiEfforts = NonNullable<SyntheticApiModel["reasoning_parameters"]>["efforts"];

function expectedThinkingLevelMap(id: string, efforts: ApiEfforts) {
  const map = Object.fromEntries(
    EFFORT_LEVELS.map(([level, effort]) => [level, efforts.includes(effort) ? effort : null]),
  );
  if (LOW_HIDDEN_MODEL_IDS.has(id)) map.low = null;
  return map;
}

const inputCheck: ModelCheck = (api, hardcoded) => {
  const apiInputs = [...api.input_modalities].sort();
  const hardcodedInputs = [...hardcoded.input].sort();
  if (JSON.stringify(apiInputs) === JSON.stringify(hardcodedInputs)) return [];
  return [{ model: hardcoded.id, field: "input", hardcoded: hardcodedInputs, api: apiInputs }];
};

const limitsCheck: ModelCheck = (api, hardcoded) => {
  const found: Discrepancy[] = [];
  if (api.context_length !== hardcoded.contextWindow) {
    found.push({
      model: hardcoded.id,
      field: "contextWindow",
      hardcoded: hardcoded.contextWindow,
      api: api.context_length,
    });
  }
  if (api.max_output_length !== hardcoded.maxTokens) {
    found.push({
      model: hardcoded.id,
      field: "maxTokens",
      hardcoded: hardcoded.maxTokens,
      api: api.max_output_length,
    });
  }
  return found;
};

const thinkingCheck: ModelCheck = (api, hardcoded) => {
  if (!api.reasoning_parameters) return [];
  const expected = expectedThinkingLevelMap(hardcoded.id, api.reasoning_parameters.efforts);
  if (JSON.stringify(expected) === JSON.stringify(hardcoded.thinkingLevelMap)) return [];
  return [
    {
      model: hardcoded.id,
      field: "thinkingLevelMap",
      hardcoded: hardcoded.thinkingLevelMap,
      api: expected,
    },
  ];
};

const PRICE_EPSILON = 0.001;

const costCheck: ModelCheck = (api, hardcoded) => {
  const prices = [
    ["cost.input", api.pricing.prompt, hardcoded.cost.input],
    ["cost.output", api.pricing.completion, hardcoded.cost.output],
    ["cost.cacheRead", api.pricing.input_cache_reads, hardcoded.cost.cacheRead],
  ] as const;
  return prices.flatMap(([field, apiPrice, hardcodedCost]) => {
    const apiCost = parseApiPrice(apiPrice);
    if (Math.abs(apiCost - hardcodedCost) <= PRICE_EPSILON) return [];
    return [{ model: hardcoded.id, field, hardcoded: hardcodedCost, api: apiCost }];
  });
};

const reasoningCheck: ModelCheck = (api, hardcoded) => {
  if (api.supported_features === undefined) return [];
  const apiSupportsReasoning = api.supported_features.includes("reasoning");
  if (apiSupportsReasoning === hardcoded.reasoning) return [];
  return [
    {
      model: hardcoded.id,
      field: "reasoning",
      hardcoded: hardcoded.reasoning,
      api: apiSupportsReasoning,
    },
  ];
};

const MODEL_CHECKS: readonly ModelCheck[] = [
  inputCheck,
  limitsCheck,
  thinkingCheck,
  costCheck,
  reasoningCheck,
];

function compareModels(
  apiModels: SyntheticApiModel[],
  hardcodedModels: typeof SYNTHETIC_MODELS,
): Discrepancy[] {
  const known = hardcodedModels.flatMap((hardcoded): Discrepancy[] => {
    const apiModel = apiModels.find((m) => m.id === hardcoded.id);
    if (!apiModel) return [{ model: hardcoded.id, field: "exists", hardcoded: true, api: false }];
    return MODEL_CHECKS.flatMap((check) => check(apiModel, hardcoded));
  });
  const added = apiModels
    .filter((apiModel) => !hardcodedModels.some((m) => m.id === apiModel.id))
    .map((apiModel) => ({ model: apiModel.id, field: "exists", hardcoded: false, api: true }));
  return [...known, ...added];
}

function discrepancyLines(d: Discrepancy): string[] {
  if (d.field !== "exists") {
    return [
      `  ${d.model}.${d.field}:`,
      `    hardcoded: ${JSON.stringify(d.hardcoded)}`,
      `    api:       ${JSON.stringify(d.api)}`,
    ];
  }
  return [
    d.hardcoded
      ? `  ${d.model}: Missing from API`
      : `  ${d.model}: Missing from hardcoded models (NEW)`,
  ];
}

function reportDiscrepancies(discrepancies: readonly Discrepancy[]): void {
  if (discrepancies.length === 0) return;
  console.error("\nModel discrepancies found:");
  console.error("==========================");
  for (const line of discrepancies.flatMap(discrepancyLines)) console.error(line);
  console.error("==========================\n");
}

const KIMI_K3_API_MODEL: SyntheticApiModel = {
  id: "hf:moonshotai/Kimi-K3",
  name: "moonshotai/Kimi-K3",
  provider: "synthetic",
  input_modalities: ["text", "image"],
  output_modalities: ["text"],
  context_length: 524288,
  max_output_length: 65536,
  pricing: {
    prompt: "$0.000003",
    completion: "$0.000015",
    input_cache_reads: "$0.00000045",
    input_cache_writes: "0",
  },
  supported_features: ["reasoning"],
  reasoning_parameters: { efforts: ["low", "high", "max"] },
};

const LOW_HIDDEN_API_MODELS: SyntheticApiModel[] = [
  {
    id: "hf:zai-org/GLM-5.3-Flash",
    name: "zai-org/GLM-5.3-Flash",
    provider: "synthetic",
    input_modalities: ["text", "image"],
    output_modalities: ["text"],
    context_length: 524288,
    max_output_length: 65536,
    pricing: {
      prompt: "$0.00000015",
      completion: "$0.0000005",
      input_cache_reads: "$0.00000004",
      input_cache_writes: "0",
    },
    supported_features: ["reasoning"],
    reasoning_parameters: { efforts: ["low", "high", "max"] },
  },
  {
    id: "hf:zai-org/GLM-5.3",
    name: "zai-org/GLM-5.3",
    provider: "synthetic",
    input_modalities: ["text"],
    output_modalities: ["text"],
    context_length: 524288,
    max_output_length: 65536,
    pricing: {
      prompt: "$0.0000014",
      completion: "$0.0000044",
      input_cache_reads: "$0.00000026",
      input_cache_writes: "0",
    },
    supported_features: ["reasoning"],
    reasoning_parameters: { efforts: ["low", "high", "max"] },
  },
];

const GLM_47_FLASH_API_MODEL: SyntheticApiModel = {
  id: "hf:zai-org/GLM-4.7-Flash",
  name: "zai-org/GLM-4.7-Flash",
  provider: "synthetic",
  input_modalities: ["text"],
  output_modalities: ["text"],
  context_length: 196608,
  max_output_length: 65536,
  pricing: {
    prompt: "$0.0000001",
    completion: "$0.0000005",
    input_cache_reads: "$0.00000002",
    input_cache_writes: "0",
  },
  supported_features: ["reasoning"],
  reasoning_parameters: { efforts: ["none", "low", "medium", "high"] },
};

const KIMI_PRO_API_MODEL: SyntheticApiModel = {
  id: "hf:moonshotai/Kimi-K3.1-Pro",
  name: "moonshotai/Kimi-K3.1-Pro",
  provider: "synthetic",
  input_modalities: ["text", "image"],
  output_modalities: ["text"],
  context_length: 524288,
  max_output_length: 65536,
  pricing: {
    prompt: "$0.000002",
    completion: "$0.00001",
    input_cache_reads: "$0.0000002",
    input_cache_writes: "0",
  },
  supported_features: ["reasoning"],
};

const NEW_API_MODEL: SyntheticApiModel = {
  id: "hf:new/model",
  name: "new/model",
  provider: "synthetic",
  input_modalities: ["text"],
  output_modalities: ["text"],
  context_length: 128000,
  max_output_length: 32768,
  pricing: {
    prompt: "$0.000001",
    completion: "$0.000002",
    input_cache_reads: "$0.000001",
    input_cache_writes: "0",
  },
  supported_features: ["reasoning"],
};

describe.runIf(process.env.SYNTHETIC_LIVE === "1")("Synthetic models against the live API", () => {
  it("should match API model definitions", { timeout: 30000 }, async () => {
    const apiModels = await fetchApiModels();
    const discrepancies = compareModels(apiModels, SYNTHETIC_MODELS);
    reportDiscrepancies(discrepancies);
    expect(discrepancies).toHaveLength(0);
  });

  it("static catalog thinkingLevelMaps match the API's declared efforts", async () => {
    const apiModels = await fetchApiModels();
    for (const apiModel of apiModels) {
      const hardcoded = SYNTHETIC_MODELS.find((m) => m.id === apiModel.id);
      if (!hardcoded?.reasoning || !apiModel.reasoning_parameters) continue;
      const expected = expectedThinkingLevelMap(apiModel.id, apiModel.reasoning_parameters.efforts);
      expect(hardcoded.thinkingLevelMap, apiModel.id).toEqual(expected);
    }
  });
});

describe("Synthetic model catalogs", () => {
  it("buildSyntheticProviderModels returns the static catalog with defaults", () => {
    const models = buildSyntheticProviderModels();
    expect(models.length).toBe(SYNTHETIC_MODELS.length);
    for (const model of models) {
      expect(model.compat?.supportsDeveloperRole).toBe(false);
      expect(model.compat?.maxTokensField).toBe("max_tokens");
      if (model.reasoning) {
        expect(model.compat?.supportsReasoningEffort).toBe(true);
      }
    }
  });

  it("buildSyntheticProviderModelsFromApi merges API data with static overrides", () => {
    const models = buildSyntheticProviderModelsFromApi([KIMI_K3_API_MODEL]);
    expect(models).toHaveLength(1);

    const model = models[0];
    expect(model.id).toBe("hf:moonshotai/Kimi-K3");
    expect(model.cost.input).toBe(3);
    expect(model.cost.cacheRead).toBeCloseTo(0.45);
    expect(model.thinkingLevelMap?.low).toBe("low");
    expect(model.thinkingLevelMap?.high).toBe("high");
    expect(model.thinkingLevelMap?.max).toBe("max");
    expect(model.thinkingLevelMap?.off).toBeNull();
    expect(model.thinkingLevelMap?.minimal).toBeNull();
    expect(model.thinkingLevelMap?.medium).toBeNull();
    expect(model.thinkingLevelMap?.xhigh).toBeNull();
    expect(model.compat?.supportsReasoningEffort).toBe(true);
  });

  it("buildSyntheticProviderModelsFromApi preserves unknown API models", () => {
    const models = buildSyntheticProviderModelsFromApi([NEW_API_MODEL]);
    expect(models).toHaveLength(1);
    expect(models[0]?.id).toBe("hf:new/model");
    expect(models[0]?.compat?.supportsReasoningEffort).toBe(true);
  });
});

describe("Synthetic model thinking levels", () => {
  it.each<SyntheticApiModel>(LOW_HIDDEN_API_MODELS)(
    "keeps $id low hidden across live and cached catalogs",
    (apiModel) => {
      const liveModel = buildSyntheticProviderModelsFromApi([apiModel])[0];
      expect(liveModel?.thinkingLevelMap).toEqual({
        off: null,
        minimal: null,
        low: null,
        medium: null,
        high: "high",
        xhigh: null,
        max: "max",
      });

      const cachedModel = buildSyntheticProviderModelsFromStore([liveModel])[0];
      expect(cachedModel?.thinkingLevelMap?.low).toBeNull();
    },
  );

  it("buildSyntheticProviderModelsFromApi maps 'none' to off and hides unlisted levels", () => {
    const models = buildSyntheticProviderModelsFromApi([GLM_47_FLASH_API_MODEL]);
    expect(models[0]?.thinkingLevelMap).toEqual({
      off: "none",
      minimal: null,
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: null,
      max: null,
    });
  });

  it("buildSyntheticProviderModelsFromApi falls back to the static map without reasoning_parameters", () => {
    const models = buildSyntheticProviderModelsFromApi([KIMI_PRO_API_MODEL]);
    expect(models[0]?.thinkingLevelMap).toEqual(
      SYNTHETIC_MODELS.find((m) => m.id === "hf:moonshotai/Kimi-K3.1-Pro")?.thinkingLevelMap,
    );
  });
});
