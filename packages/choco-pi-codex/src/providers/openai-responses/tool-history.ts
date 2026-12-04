import type { BoundaryValue } from "@choco-pi/code-mode/runtime-values";
import { isString } from "@choco-pi/code-mode/value-guards";
import { isJsonObject, type JsonObject } from "@choco-pi/code-mode/runtime-values";
import { shortHash } from "./signatures.ts";

type ToolFamily = "function" | "custom" | "search";

type PairedCall = {
  family: ToolFamily;
  id: string;
  index: number;
};

type HistoryRecord = JsonObject;

function isRecord<T>(value: T): value is Extract<T, object> & HistoryRecord {
  return isJsonObject(value);
}

function callId(item: BoundaryValue): string | undefined {
  return isRecord(item) && isString(item.call_id) ? item.call_id : undefined;
}

function callFamily(item: BoundaryValue): ToolFamily | undefined {
  if (!isRecord(item)) return undefined;
  if (item.type === "function_call" || item.type === "local_shell_call") return "function";
  if (item.type === "custom_tool_call") return "custom";
  if (item.type === "tool_search_call") return "search";
  return undefined;
}

function outputFamily(item: BoundaryValue): ToolFamily | undefined {
  if (!isRecord(item)) return undefined;
  if (item.type === "function_call_output") return "function";
  if (item.type === "custom_tool_call_output") return "custom";
  if (item.type === "tool_search_output" && item.execution !== "server" && isString(item.call_id))
    return "search";
  return undefined;
}

function syntheticOutputId(prefix: string, call: HistoryRecord): string | undefined {
  const sourceId = call.id;
  return isString(sourceId) && sourceId !== ""
    ? `${prefix}_${shortHash(`${prefix}:${sourceId}`)}`
    : undefined;
}

interface SyntheticCustomToolOutput {
  type: "custom_tool_call_output";
  id?: string;
  call_id: string;
  output: string;
}
interface SyntheticSearchToolOutput {
  type: "tool_search_output";
  id?: string;
  call_id: string;
  status: "completed";
  execution: "client";
  tools: never[];
}
interface SyntheticFunctionToolOutput {
  type: "function_call_output";
  id?: string;
  call_id: string;
  output: string;
}
export type SyntheticToolOutput =
  | SyntheticCustomToolOutput
  | SyntheticSearchToolOutput
  | SyntheticFunctionToolOutput;

function syntheticOutput(call: HistoryRecord, family: ToolFamily, id: string): SyntheticToolOutput {
  if (family === "custom") {
    const outputId = syntheticOutputId("ctco", call);
    const output: SyntheticCustomToolOutput = {
      type: "custom_tool_call_output",
      call_id: id,
      output: "aborted",
    };
    if (outputId) output.id = outputId;
    return output;
  }
  if (family === "search") {
    const outputId = syntheticOutputId("tso", call);
    const output: SyntheticSearchToolOutput = {
      type: "tool_search_output",
      call_id: id,
      status: "completed",
      execution: "client",
      tools: [],
    };
    if (outputId) output.id = outputId;
    return output;
  }
  const outputId = syntheticOutputId("fco", call);
  const output: SyntheticFunctionToolOutput = {
    type: "function_call_output",
    call_id: id,
    output: "aborted",
  };
  if (outputId) output.id = outputId;
  return output;
}

interface ToolCallPairing {
  calls: Map<string, PairedCall>;
  validCalls: Set<number>;
  droppedCalls: Set<number>;
}

interface ToolOutputMatching {
  matchedCalls: Set<string>;
  droppedOutputs: Set<number>;
}

function pairToolCalls(input: readonly BoundaryValue[]): ToolCallPairing {
  const pairing: ToolCallPairing = {
    calls: new Map(),
    validCalls: new Set(),
    droppedCalls: new Set(),
  };
  for (const [index, item] of input.entries()) {
    const family = callFamily(item);
    const id = callId(item);
    if (!family || id === undefined) continue;
    if (id === "" || !isRecord(item) || pairing.calls.has(id)) {
      pairing.droppedCalls.add(index);
      continue;
    }
    pairing.calls.set(id, { family, id, index });
    pairing.validCalls.add(index);
  }
  return pairing;
}

function matchToolOutputs(
  input: readonly BoundaryValue[],
  calls: ReadonlyMap<string, PairedCall>,
): ToolOutputMatching {
  const matching: ToolOutputMatching = { matchedCalls: new Set(), droppedOutputs: new Set() };
  for (const [index, item] of input.entries()) {
    const family = outputFamily(item);
    if (!family) continue;
    const id = callId(item);
    const call = id === undefined ? undefined : calls.get(id);
    if (
      !call ||
      call.family !== family ||
      call.index >= index ||
      matching.matchedCalls.has(call.id)
    ) {
      matching.droppedOutputs.add(index);
      continue;
    }
    matching.matchedCalls.add(call.id);
  }
  return matching;
}

function missingToolOutput(
  item: BoundaryValue,
  index: number,
  pairing: ToolCallPairing,
  matching: ToolOutputMatching,
): SyntheticToolOutput | undefined {
  const family = callFamily(item);
  const id = callId(item);
  if (!family || !pairing.validCalls.has(index) || !isRecord(item) || id === undefined)
    return undefined;
  if (matching.matchedCalls.has(id)) return undefined;
  return syntheticOutput(item, family, id);
}

export function normalizeResponsesToolHistory<T>(input: T[]): (T | SyntheticToolOutput)[] {
  const pairing = pairToolCalls(input);
  const matching = matchToolOutputs(input, pairing.calls);
  let normalized: (T | SyntheticToolOutput)[] | undefined;
  for (const [index, item] of input.entries()) {
    if (pairing.droppedCalls.has(index) || matching.droppedOutputs.has(index)) {
      normalized ??= input.slice(0, index);
      continue;
    }
    if (normalized) normalized.push(item);
    const missing = missingToolOutput(item, index, pairing, matching);
    if (!missing) continue;
    normalized ??= input.slice(0, index + 1);
    normalized.push(missing);
  }
  return normalized ?? input;
}
