import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

function allowedModels(ctx: ExtensionContext): readonly Model<Api>[] {
  if (ctx.scopedModels.length === 0) return ctx.modelRegistry.getAvailable();
  return ctx.scopedModels.map(({ model }) => model);
}

export function resolveAllowedModel(ctx: ExtensionContext, value: string): Model<Api> | undefined {
  const separator = value.indexOf("/");
  if (separator <= 0) return undefined;
  const provider = value.slice(0, separator);
  const id = value.slice(separator + 1);
  return allowedModels(ctx).find((model) => model.provider === provider && model.id === id);
}
