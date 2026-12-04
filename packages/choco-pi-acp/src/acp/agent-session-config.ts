import { type SessionConfigOption, RequestError } from "@agentclientprotocol/sdk/unstable";
import type { PiState, PiAvailableModels } from "../pi-rpc/protocol.ts";
import type { PiRpcProcessLike } from "../pi-rpc/process.ts";
import { missingPiCapability } from "./agent-rpc.ts";
import type { AcpConnection } from "./session.ts";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

export type AdvertisedModel = {
  modelId: string;
  name: string;
  description?: string | null;
};

export type SessionModeDescriptor = {
  id: string;
  name: string;
  description?: string | null;
};

export type ThinkingState = {
  availableModes: SessionModeDescriptor[];
  currentModeId: string;
};

export type ModelState = {
  availableModels: AdvertisedModel[];
  currentModelId: string;
};

export type SessionConfigState = {
  models: ModelState | null;
  modes: ThinkingState;
};

export type SessionConfiguration = SessionConfigState & {
  configOptions: SessionConfigOption[];
};

export type PiPreloadedState = {
  state?: PiState | null;
  availableModels?: PiAvailableModels | null;
};

export const MODEL_CONFIG_ID = "model";

export const THOUGHT_LEVEL_CONFIG_ID = "thought_level";

export function isThinkingLevel(x: string): x is ThinkingLevel {
  return (
    x === "off" || x === "minimal" || x === "low" || x === "medium" || x === "high" || x === "xhigh"
  );
}

export async function getThinkingState(
  proc: PiRpcProcessLike,
  pre?: Pick<PiPreloadedState, "state">,
): Promise<ThinkingState> {
  let current: ThinkingLevel = "medium";

  const state =
    pre?.state ??
    (await (async () => {
      try {
        if (!proc.getState) throw missingPiCapability("get_state");
        return await proc.getState();
      } catch {
        return null;
      }
    })());

  const tl = state?.thinkingLevel ?? null;
  if (tl && isThinkingLevel(tl)) current = tl;

  const available: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh"];

  return {
    currentModeId: current,
    availableModes: available.map((id) => ({
      id,
      name: `Thinking: ${id}`,
      description: null,
    })),
  };
}

export async function getSessionConfiguration(
  proc: PiRpcProcessLike,
  pre?: PiPreloadedState,
): Promise<SessionConfiguration> {
  const [models, modes] = await Promise.all([
    getModelState(proc, pre),
    getThinkingState(proc, { state: pre?.state }),
  ]);

  return {
    configOptions: buildConfigOptions({ models, modes }),
    models,
    modes,
  };
}

export function buildConfigOptions(state: SessionConfigState): SessionConfigOption[] {
  const configOptions: SessionConfigOption[] = [
    {
      type: "select",
      id: THOUGHT_LEVEL_CONFIG_ID,
      category: "thought_level",
      name: "Thinking",
      description: "Set the reasoning effort for this session",
      currentValue: state.modes.currentModeId,
      options: state.modes.availableModes.map((mode) => ({
        value: mode.id,
        name: mode.name,
        description: mode.description ?? null,
      })),
    },
  ];

  if (state.models?.availableModels.length) {
    configOptions.unshift({
      type: "select",
      id: MODEL_CONFIG_ID,
      category: "model",
      name: "Model",
      description: "Select the model for this session",
      currentValue: state.models.currentModelId,
      options: state.models.availableModels.map((model) => ({
        value: model.modelId,
        name: model.name,
        description: model.description ?? null,
      })),
    });
  }

  return configOptions;
}

export async function getModelState(
  proc: PiRpcProcessLike,
  pre?: PiPreloadedState,
): Promise<ModelState | null> {
  const data = pre?.availableModels ?? (await fetchAvailableModels(proc));
  const availableModels = advertisedModels(data);
  const state = pre?.state ?? (await fetchState(proc));
  const currentModelId = currentModelIdOf(state);

  if (!availableModels.length && !currentModelId) return null;

  return {
    availableModels,
    currentModelId: currentModelId ?? availableModels[0]?.modelId ?? "default",
  };
}

async function fetchAvailableModels(proc: PiRpcProcessLike): Promise<PiAvailableModels | null> {
  try {
    if (!proc.getAvailableModels) throw missingPiCapability("get_available_models");
    return await proc.getAvailableModels();
  } catch {
    return null;
  }
}

async function fetchState(proc: PiRpcProcessLike): Promise<PiState | null> {
  try {
    if (!proc.getState) throw missingPiCapability("get_state");
    return await proc.getState();
  } catch {
    return null;
  }
}

function advertisedModels(data: PiAvailableModels | null): AdvertisedModel[] {
  const availableModels: AdvertisedModel[] = [];
  for (const model of data?.models ?? []) {
    const provider = model.provider.trim();
    const id = model.id.trim();
    if (!provider || !id) continue;

    const name = model.name ?? id;
    availableModels.push({
      modelId: `${provider}/${id}`,
      name: `${provider}/${name}`,
      description: null,
    });
  }
  return availableModels;
}

function currentModelIdOf(state: PiState | null): string | null {
  const model = state?.model;
  if (!model) return null;
  const provider = (model.provider ?? "").trim();
  const id = (model.id ?? "").trim();
  return provider && id ? `${provider}/${id}` : null;
}

export async function emitConfigOptionsUpdate(
  conn: AcpConnection,
  sessionId: string,
  proc: PiRpcProcessLike,
): Promise<SessionConfigOption[]> {
  const { configOptions } = await getSessionConfiguration(proc);

  await conn.sessionUpdate({
    sessionId,
    update: {
      sessionUpdate: "config_option_update",
      configOptions,
    },
  });

  return configOptions;
}

export async function setSessionModel(
  proc: PiRpcProcessLike,
  requestedModelId: string,
): Promise<void> {
  let provider: string | null = null;
  let modelId: string | null = null;

  if (requestedModelId.includes("/")) {
    const [candidateProvider, ...rest] = requestedModelId.split("/");
    provider = candidateProvider;
    modelId = rest.join("/");
  } else {
    modelId = requestedModelId;
  }

  if (!provider) {
    if (!proc.getAvailableModels) throw missingPiCapability("get_available_models");
    const data = await proc.getAvailableModels();
    const found = data.models.find((model) => model.id === modelId);
    if (found) {
      provider = found.provider;
      modelId = found.id;
    }
  }

  if (!provider || !modelId) {
    throw RequestError.invalidParams(`Unknown modelId: ${requestedModelId}`);
  }

  if (!proc.setModel) throw missingPiCapability("set_model");
  await proc.setModel(provider, modelId);
}
