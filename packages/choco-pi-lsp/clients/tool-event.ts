import { readObjectProperty, type LspBoundaryValue } from "./runtime-guards.ts";
import { sanitizeCorrelationId } from "./read-guard-logger.ts";

export function isToolCallEventType(toolName: string, event: LspBoundaryValue): boolean {
  return readObjectProperty(event, "toolName") === toolName;
}

export function resolveToolCallCorrelationId(event: LspBoundaryValue): string | undefined {
  for (const key of ["toolCallId", "callId", "requestId", "id"]) {
    const candidate = readObjectProperty(event, key);
    const sanitized = sanitizeCorrelationId(candidate);
    if (sanitized) return sanitized;
  }
  return undefined;
}
