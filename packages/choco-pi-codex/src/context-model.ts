import type { Api, Model } from "@earendil-works/pi-ai";

export function contextModel(ctx: {
  readonly model: Model<Api> | undefined;
}): Model<Api> | undefined {
  return ctx.model;
}
