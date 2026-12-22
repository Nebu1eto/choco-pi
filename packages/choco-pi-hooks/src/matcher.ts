import path from "node:path";
import { PROJECT_DIR_FIELD } from "./executor.ts";
import type { HookEventName, JsonObject } from "./types.ts";
import { scalarText } from "./validation.ts";

const NARROW_EXACT = new Set<HookEventName>(["FileChanged", "StopFailure"]);
const NO_MATCHER = new Set<HookEventName>([
  "UserPromptSubmit",
  "PostToolBatch",
  "Stop",
  "TeammateIdle",
  "TaskCreated",
  "TaskCompleted",
  "WorktreeCreate",
  "WorktreeRemove",
  "CwdChanged",
  "MessageDisplay",
]);

export function canonicalModelName(model: string): string {
  return model
    .trim()
    .toLowerCase()
    .replace(/\[[^\]]*\]$/, "")
    .replace(/^(?:[a-z]{2}\.)?anthropic\./, "")
    .replace(/@.*$/, "")
    .replace(/-v\d+(?::\d+)?$/, "")
    .replace(/-\d{8}$/, "");
}

type MatcherValueReader = (input: JsonObject) => string;

function inputField(field: string): MatcherValueReader {
  return (input) => scalarText(input[field]);
}

const toolName = inputField("tool_name");
const trigger = inputField("trigger");
const source = inputField("source");
const agentType = inputField("agent_type");
const mcpServerName = inputField("mcp_server_name");

function baseName(file: string): string {
  return file.replaceAll("\\", "/").split("/").at(-1) ?? "";
}

function changedFileName(input: JsonObject): string {
  return baseName(scalarText(input.file_path));
}

export function fileNames(matcher: string | undefined): string[] {
  return matcher?.split("|").filter(Boolean) ?? [];
}

export function namesFile(name: string, file: string, projectDir: string): boolean {
  return name === baseName(file) || path.resolve(projectDir, name) === path.resolve(file);
}

function namesChangedFile(matcher: string, input: JsonObject): boolean {
  const projectDir = scalarText(input[PROJECT_DIR_FIELD]) || scalarText(input.cwd);
  const file = scalarText(input.file_path);
  return fileNames(matcher).some((name) => namesFile(name, file, projectDir));
}

function targetModel(input: JsonObject): string {
  return canonicalModelName(scalarText(input.to_model));
}

const MATCHER_VALUE_READERS = new Map<HookEventName, MatcherValueReader>([
  ["PreToolUse", toolName],
  ["PostToolUse", toolName],
  ["PostToolUseFailure", toolName],
  ["PermissionRequest", toolName],
  ["PermissionDenied", toolName],
  ["SessionStart", source],
  ["Setup", trigger],
  ["SessionEnd", inputField("reason")],
  ["Notification", inputField("notification_type")],
  ["SubagentStart", agentType],
  ["SubagentStop", agentType],
  ["PreCompact", trigger],
  ["PostCompact", trigger],
  ["ConfigChange", source],
  ["DirectoryAdded", source],
  ["FileChanged", changedFileName],
  ["StopFailure", inputField("error")],
  ["InstructionsLoaded", inputField("load_reason")],
  ["UserPromptExpansion", inputField("command_name")],
  ["Elicitation", mcpServerName],
  ["ElicitationResult", mcpServerName],
  ["PreModelSwitch", targetModel],
  ["PostModelSwitch", targetModel],
]);

export function matcherValue(event: HookEventName, input: JsonObject): string {
  return MATCHER_VALUE_READERS.get(event)?.(input) ?? "";
}

export function matches(
  event: HookEventName,
  matcher: string | undefined,
  input: JsonObject,
): boolean {
  if (NO_MATCHER.has(event)) return true;
  if (matcher === undefined || matcher === "" || matcher === "*") return true;
  if (event === "FileChanged" && namesChangedFile(matcher, input)) return true;
  const value = matcherValue(event, input);
  const exactChars = NARROW_EXACT.has(event) ? /^[A-Za-z0-9_|]+$/ : /^[A-Za-z0-9_\- ,|]+$/;
  if (exactChars.test(matcher)) {
    const separator = NARROW_EXACT.has(event) ? /\|/ : /[|,]/;
    return matcher.split(separator).some((part) => part.trim() === value);
  }
  try {
    return new RegExp(matcher).test(value);
  } catch {
    return false;
  }
}
