import * as path from "node:path";
import { isString, readObjectProperty, type LspBoundaryValue } from "./runtime-guards.ts";

export interface ShellCall {
  readonly command: string;
  readonly cwd: string;
}

export interface ShellResult {
  readonly toolName: string;
  readonly input?: LspBoundaryValue;
  readonly details?: LspBoundaryValue;
  readonly isError?: boolean;
}

const COMMAND_FIELDS: ReadonlyMap<string, string> = new Map([
  ["bash", "command"],
  ["exec_command", "cmd"],
]);

export function shellCall(
  toolName: string,
  input: LspBoundaryValue,
  cwd: string,
): ShellCall | undefined {
  const field = COMMAND_FIELDS.get(toolName);
  const command = field === undefined ? undefined : readObjectProperty(input, field);
  if (!isString(command)) return undefined;
  const workdir = readObjectProperty(input, "workdir");
  return { command, cwd: isString(workdir) ? path.resolve(cwd, workdir) : cwd };
}

export function finishedShellCall(result: ShellResult, cwd: string): ShellCall | undefined {
  if (result.isError === true) return undefined;
  const exitCode = readObjectProperty(result.details, "exit_code");
  const isRunning = readObjectProperty(result.details, "session_id") !== undefined;
  if (isRunning || (exitCode !== undefined && exitCode !== 0)) return undefined;
  return shellCall(result.toolName, result.input, cwd);
}
