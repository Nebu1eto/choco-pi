import { compile, obj, oneOf, str } from "@earendil-works/pi-schema";

import { type JsonValue, isJsonRecord, isJsonValue } from "../background/contract.ts";
import { type ModelBudget, summaryOutputTokens } from "../budget.ts";
import type { RuntimeValue } from "../guards.ts";
import type { WireBody } from "./capture.ts";
import { COMPACT_BETA } from "./details.ts";

const REPLACED_KEYS: ReadonlySet<string> = new Set([
  "model",
  "messages",
  "stream",
  "max_tokens",
  "betas",
  "compaction",
  "stop_sequences",
  "context_management",
]);
const isForcedToolChoice = compile(obj({ type: oneOf(["any", "tool"]) }, { open: true })).check;
const isHighEffortConfig = compile(obj({ effort: oneOf(["xhigh", "max"]) }, { open: true })).check;
const isEffortConfig = compile(obj({ effort: str() }, { open: true })).check;

interface LanePayloadOptions {
  readonly betas: readonly string[];
  readonly maxOutputTokens: number;
  readonly instructions?: string;
}

export const MAX_COMPACTION_INSTRUCTIONS = 16_384;

export function carriesHighEffort(body: WireBody, prefixLength?: number): boolean {
  const end = Math.min(prefixLength ?? body.messages.length, body.messages.length);
  for (let index = end - 1; index >= 0; index -= 1) {
    const config = body.messages[index]?.output_config;
    if (isEffortConfig(config)) return isHighEffortConfig(config);
  }
  return isHighEffortConfig(body.output_config);
}

export function laneOutputTokens(
  body: WireBody,
  requested: number,
  model: Pick<ModelBudget, "maxTokens" | "reasoning">,
  prefixLength?: number,
): number {
  return summaryOutputTokens(model, requested, carriesHighEffort(body, prefixLength));
}

export function instructionLength(text: string): number {
  return Array.from(text).length;
}

interface LanePayload {
  readonly payload: WireBody;
  readonly betas: readonly string[];
  readonly removed: readonly string[];
}

function compactionOutputConfig(value: JsonValue, removed: string[]): JsonValue | undefined {
  if (!isJsonRecord(value)) return structuredClone(value);
  const result: JsonObject = {};
  for (const [name, item] of Object.entries(value)) {
    if (name === "format") {
      removed.push("output_config.format");
      continue;
    }
    if (name === "task_budget" && isJsonRecord(item) && "remaining" in item) {
      removed.push("output_config.task_budget.remaining");
      result[name] = copyWithout(item, "remaining");
      continue;
    }
    result[name] = structuredClone(item);
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

interface JsonObject {
  [key: string]: JsonValue;
}

function copyWithout(record: Readonly<JsonObject>, omitted: string): JsonObject {
  const copy: JsonObject = {};
  for (const [field, value] of Object.entries(record))
    if (field !== omitted) copy[field] = structuredClone(value);
  return copy;
}

function carriedFieldValue(
  name: string,
  value: RuntimeValue,
  removed: string[],
): JsonValue | undefined {
  if (REPLACED_KEYS.has(name)) {
    if (name === "stop_sequences" || name === "context_management") removed.push(name);
    return undefined;
  }
  if (name === "tool_choice" && isForcedToolChoice(value)) {
    removed.push("tool_choice");
    return undefined;
  }
  if (!isJsonValue(value)) return undefined;
  if (name === "output_config") return compactionOutputConfig(value, removed);
  return structuredClone(value);
}

function compactionDirective(instructions: string | undefined): JsonValue {
  if (instructions === undefined || instructions.trim().length === 0) {
    return { type: "summarize" };
  }
  if (instructionLength(instructions) > MAX_COMPACTION_INSTRUCTIONS) {
    throw new RangeError(
      `compaction instructions exceed ${MAX_COMPACTION_INSTRUCTIONS} characters`,
    );
  }
  return { type: "summarize", instructions };
}

export function buildLanePayload(
  body: WireBody,
  prefixLength: number,
  options: LanePayloadOptions,
): LanePayload {
  if (prefixLength < 1 || prefixLength > body.messages.length) {
    throw new RangeError(`prefix length ${prefixLength} outside captured request`);
  }
  const removed: string[] = [];
  const payload: WireBody = {
    model: body.model,
    messages: structuredClone(body.messages.slice(0, prefixLength)),
  };
  for (const [name, value] of Object.entries(body)) {
    const carried = carriedFieldValue(name, value, removed);
    if (carried !== undefined) payload[name] = carried;
  }
  payload.max_tokens = options.maxOutputTokens;
  payload.compaction = compactionDirective(options.instructions);
  const betas = [...new Set([...options.betas, COMPACT_BETA])];
  payload.betas = [...betas];
  return { payload, betas, removed };
}
