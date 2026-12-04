import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { JsonSchema, Static } from "@earendil-works/pi-schema";
import { Type } from "typebox";
import type { BoundaryValue } from "./adapter/runtime-values.ts";

export type HostSchema = ToolDefinition["parameters"];

export const hostParams = <S extends JsonSchema>(schema: S) => Type.Unsafe<Static<S>>(schema);

/** Host parameter schema for tools whose prepareArguments and execute receive and re-parse unvalidated arguments. */
export const hostBoundaryParams = (schema: JsonSchema) => Type.Unsafe<BoundaryValue>(schema);

export type HostBoundarySchema = ReturnType<typeof hostBoundaryParams>;
