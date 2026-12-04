import { type BoundaryValue, boundaryText, isBoundaryRecord, isNumber } from "../../boundary.ts";
import { stringField, toolResultText, type PiToolResult } from "../../pi-rpc/protocol.ts";

function propertyValue(value: BoundaryValue, key: string): BoundaryValue {
  return isBoundaryRecord(value) ? value[key] : undefined;
}

function anyNumberField(value: BoundaryValue, key: string): number | undefined {
  const field = propertyValue(value, key);
  return isNumber(field) ? field : undefined;
}

export function toolResultToText(result: PiToolResult): string {
  if (!result) return "";

  const details = propertyValue(result, "details");

  const diff = stringField(details, "diff");
  if (diff?.trim()) {
    return diff;
  }

  const blocks = toolResultText(result);
  if (blocks) return blocks;

  return processOutputText(result, details) ?? serializedToolResult(result);
}

function processStdout(result: PiToolResult, details: BoundaryValue): string | undefined {
  return (
    stringField(details, "stdout") ??
    stringField(result, "stdout") ??
    stringField(details, "output") ??
    stringField(result, "output")
  );
}

function processExitCode(result: PiToolResult, details: BoundaryValue): number | undefined {
  return (
    anyNumberField(details, "exitCode") ??
    anyNumberField(result, "exitCode") ??
    anyNumberField(details, "code") ??
    anyNumberField(result, "code")
  );
}

function nonBlank(text: string | undefined): string | undefined {
  return text?.trim() ? text : undefined;
}

function processOutputText(result: PiToolResult, details: BoundaryValue): string | undefined {
  const stdout = nonBlank(processStdout(result, details));
  const stderr = nonBlank(stringField(details, "stderr") ?? stringField(result, "stderr"));
  const exitCode = processExitCode(result, details);
  if (stdout === undefined && stderr === undefined) return undefined;
  const parts: string[] = [];
  if (stdout !== undefined) parts.push(stdout);
  if (stderr !== undefined) parts.push(`stderr:\n${stderr}`);
  if (exitCode !== undefined) parts.push(`exit code: ${exitCode}`);
  return parts.join("\n\n").trimEnd();
}

function serializedToolResult(result: PiToolResult): string {
  try {
    return JSON.stringify(result, null, 2);
  } catch {
    return boundaryText(result);
  }
}
