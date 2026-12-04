import {
  isBoolean,
  isNumber,
  isRuntimeArray,
  isRuntimeRecord,
  isString,
  type RuntimeValue,
} from "@choco-pi/shared/runtime-values";

import type { AgentBrowserResultRecord, AgentBrowserResultValue } from "./contracts.ts";

function isAgentBrowserResultLeaf(value: RuntimeValue): boolean {
  return (
    value === null || value === undefined || isBoolean(value) || isNumber(value) || isString(value)
  );
}

function isAgentBrowserResultValue(value: RuntimeValue): value is AgentBrowserResultValue {
  const pending: RuntimeValue[] = [value];
  const visited = new Set<RuntimeValue>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (isAgentBrowserResultLeaf(current) || visited.has(current)) continue;
    if (!isRuntimeArray(current) && !isRuntimeRecord(current)) return false;
    visited.add(current);
    for (const child of isRuntimeArray(current) ? current : Object.values(current)) {
      pending.push(child);
    }
  }
  return true;
}

export function isAgentBrowserResultRecord(
  value: AgentBrowserResultValue,
): value is AgentBrowserResultRecord {
  return isRuntimeRecord(value);
}

export function parseAgentBrowserResultValue(value: RuntimeValue): AgentBrowserResultValue {
  return isAgentBrowserResultValue(value) ? value : undefined;
}

export function parseAgentBrowserResultRecord(
  value: RuntimeValue,
): AgentBrowserResultRecord | undefined {
  const parsed = parseAgentBrowserResultValue(value);
  return isAgentBrowserResultRecord(parsed) ? parsed : undefined;
}
