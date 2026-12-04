import { compile, str } from "@earendil-works/pi-schema";
import {
  isBigInt,
  isBoolean,
  isNumber,
  isSymbol,
  type RuntimeValue as HostValue,
} from "@choco-pi/shared/runtime-values";

const stringCheck = compile(str()).check;

export type RuntimeValue = string | number | boolean | bigint | symbol | object | null | undefined;

export interface RuntimeRecord {
  id?: RuntimeValue;
  type?: RuntimeValue;
  delta?: RuntimeValue;
  description?: RuntimeValue;
  result?: RuntimeValue;
  error?: RuntimeValue;
  workflowId?: RuntimeValue;
  workflowStepId?: RuntimeValue;
  agentTranscriptPath?: RuntimeValue;
  claim?: RuntimeValue;
  resolve?: RuntimeValue;
  event?: RuntimeValue;
  params?: RuntimeValue;
  current?: RuntimeValue;
  serverName?: RuntimeValue;
  message?: RuntimeValue;
  mode?: RuntimeValue;
  url?: RuntimeValue;
  elicitationId?: RuntimeValue;
  requestedSchema?: RuntimeValue;
  action?: RuntimeValue;
  content?: RuntimeValue;
  filePath?: RuntimeValue;
  memoryType?: RuntimeValue;
  loadReason?: RuntimeValue;
  triggerFilePath?: RuntimeValue;
  parentFilePath?: RuntimeValue;
  command?: RuntimeValue;
  file_path?: RuntimeValue;
  path?: RuntimeValue;
  parentSessionId?: RuntimeValue;
  agentId?: RuntimeValue;
  agentType?: RuntimeValue;
}

export function isStringValue<Value>(value: Value): value is Value & string {
  return stringCheck(value);
}

export function isBooleanValue<Value>(value: Value): value is Value & boolean {
  return value === true || value === false;
}

export function isFunctionValue<Value>(value: Value): value is Value & CallableFunction {
  return value instanceof Function;
}

export function parseRuntimeRecord(value: HostValue): RuntimeRecord | undefined {
  if (
    value === null ||
    value === undefined ||
    Object(value) !== value ||
    value instanceof Function ||
    Array.isArray(value)
  ) {
    return undefined;
  }
  return value;
}

export function scalarText(value: HostValue): string {
  if (value === undefined || value === null) return "";
  if (isStringValue(value)) return value;
  if (isNumber(value) || isBoolean(value) || isBigInt(value) || isSymbol(value)) {
    return String(value);
  }
  return JSON.stringify(value) ?? "";
}
