import type { ArgvDescriptor } from "./argv-descriptor.ts";
import {
  hasOnlyBooleanFlags,
  hasOnlyOptionFlags,
  isNonFlagToken,
  stripSessionlessGlobalFlags,
} from "./argv-grammar.ts";

const SESSIONLESS_AUTH_SUBCOMMANDS = new Set(["save", "list", "show", "delete", "remove"]);
const PLUGIN_SESSIONLESS_SUBCOMMANDS = new Set(["list", "show", "add", "run"]);
const EMPTY_BOOLEAN_FLAGS = new Set<string>();
const JSON_BOOLEAN_FLAGS = new Set(["--json"]);
const AUTH_SAVE_BOOLEAN_FLAGS = new Set(["--json", "--password-stdin"]);
const AUTH_SAVE_VALUE_FLAGS = new Set([
  "--password",
  "--password-selector",
  "--submit-selector",
  "--url",
  "--username",
  "--username-selector",
]);
const DASHBOARD_SUBCOMMANDS = new Set(["start", "stop"]);
const DASHBOARD_START_VALUE_FLAGS = new Set(["--port"]);
const DOCTOR_BOOLEAN_FLAGS = new Set([
  "--fix",
  "--headed",
  "--json",
  "--offline",
  "--quick",
  "--webgpu",
]);
const INSTALL_BOOLEAN_FLAGS = new Set(["--with-deps", "-d"]);
const STATE_CLEAN_VALUE_FLAGS = new Set(["--older-than"]);
const SESSION_ID_VALUE_FLAGS = new Set(["--scope", "--prefix"]);

function isSessionlessAuthCommand(commandTokens: readonly string[]): boolean {
  const [, subcommand, target, ...rest] = commandTokens;
  if (!SESSIONLESS_AUTH_SUBCOMMANDS.has(subcommand ?? "")) return false;
  if (subcommand === "list") return target === undefined;
  if (!isNonFlagToken(target)) return false;
  if (subcommand === "save")
    return hasOnlyOptionFlags(rest, AUTH_SAVE_BOOLEAN_FLAGS, AUTH_SAVE_VALUE_FLAGS);
  return rest.length === 0;
}

function isSessionlessDashboardCommand(commandTokens: readonly string[]): boolean {
  const [, subcommand, ...rest] = commandTokens;
  if (subcommand === undefined) return true;
  if (!DASHBOARD_SUBCOMMANDS.has(subcommand)) return false;
  return subcommand === "start"
    ? hasOnlyOptionFlags(rest, JSON_BOOLEAN_FLAGS, DASHBOARD_START_VALUE_FLAGS)
    : rest.length === 0;
}

function isSessionlessStateClearCommand(commandTokens: readonly string[]): boolean {
  const [, , firstArg, secondArg, ...rest] = commandTokens;
  if ((firstArg === "--all" || firstArg === "-a") && secondArg === undefined) return true;
  if (!isNonFlagToken(firstArg)) return false;
  return secondArg === undefined || (secondArg === "--all" && rest.length === 0);
}

function isSessionlessStateCleanCommand(commandTokens: readonly string[]): boolean {
  const optionTokens = commandTokens.slice(2);
  return (
    optionTokens.length > 0 &&
    hasOnlyOptionFlags(optionTokens, EMPTY_BOOLEAN_FLAGS, STATE_CLEAN_VALUE_FLAGS)
  );
}

const SESSIONLESS_STATE_SUBCOMMAND_CHECKS = new Map<
  string,
  (commandTokens: readonly string[]) => boolean
>([
  ["list", ([, , firstArg]) => firstArg === undefined],
  ["show", ([, , firstArg, secondArg]) => isNonFlagToken(firstArg) && secondArg === undefined],
  [
    "rename",
    ([, , firstArg, secondArg, ...rest]) =>
      isNonFlagToken(firstArg) && isNonFlagToken(secondArg) && rest.length === 0,
  ],
  ["clean", isSessionlessStateCleanCommand],
  ["clear", isSessionlessStateClearCommand],
]);

function isSessionlessStateCommand(commandTokens: readonly string[]): boolean {
  const isSessionlessSubcommand = SESSIONLESS_STATE_SUBCOMMAND_CHECKS.get(commandTokens[1] ?? "");
  return isSessionlessSubcommand ? isSessionlessSubcommand(commandTokens) : false;
}

function isSessionlessPluginCommand(commandTokens: readonly string[]): boolean {
  const [, subcommand] = commandTokens;
  if (subcommand === undefined) return true;
  return PLUGIN_SESSIONLESS_SUBCOMMANDS.has(subcommand);
}

function isSessionlessSessionCommand(commandTokens: readonly string[]): boolean {
  const [, subcommand, ...rest] = commandTokens;
  if (subcommand === "list" || subcommand === "info") return rest.length === 0;
  if (subcommand === "id")
    return hasOnlyOptionFlags(rest, JSON_BOOLEAN_FLAGS, SESSION_ID_VALUE_FLAGS);
  return false;
}

function isSessionlessCommand(commandTokens: readonly string[]): boolean {
  const normalizedTokens = stripSessionlessGlobalFlags(commandTokens);
  const [command, subcommand] = normalizedTokens;
  if (command === "skills") return ["list", "get", "path"].includes(subcommand ?? "");
  if (command === "auth") return isSessionlessAuthCommand(normalizedTokens);
  if (command === "plugin") return isSessionlessPluginCommand(normalizedTokens);
  if (command === "mcp") return true;
  if (command === "dashboard") return isSessionlessDashboardCommand(normalizedTokens);
  if (command === "device") return normalizedTokens.length === 2 && subcommand === "list";
  if (command === "doctor")
    return hasOnlyBooleanFlags(normalizedTokens.slice(1), DOCTOR_BOOLEAN_FLAGS);
  if (command === "install")
    return hasOnlyBooleanFlags(normalizedTokens.slice(1), INSTALL_BOOLEAN_FLAGS);
  if (command === "profiles" || command === "upgrade") return normalizedTokens.length === 1;
  if (command === "session") return isSessionlessSessionCommand(normalizedTokens);
  if (command === "state") return isSessionlessStateCommand(normalizedTokens);
  return false;
}

export function needsManagedSession(descriptor: ArgvDescriptor): boolean {
  return !isSessionlessCommand(descriptor.upstreamCommandTokens);
}
