import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import {
  type CompilationResult,
  type InputRecord,
  type ValueValidationResult,
  isInputRecord,
  isNonEmptyString,
  isNumber,
  isOneOf,
  isStringArray,
} from "./shared.ts";
import {
  AGENT_BROWSER_ELECTRON_ACTIONS,
  AGENT_BROWSER_ELECTRON_HANDOFFS,
  AGENT_BROWSER_ELECTRON_LIST_FIELDS,
  AGENT_BROWSER_ELECTRON_PROBE_FIELDS,
  AGENT_BROWSER_ELECTRON_RESERVED_APP_ARGS,
  AGENT_BROWSER_ELECTRON_TARGET_TYPES,
  type CompiledAgentBrowserElectron,
} from "./types.ts";

function validateOptionalNonEmptyString(
  input: InputRecord,
  fieldName: string,
): ValueValidationResult<string> {
  const value = input[fieldName];
  if (value === undefined) return {};
  if (!isNonEmptyString(value)) {
    return { error: `electron.${fieldName} must be a non-empty string when provided.` };
  }
  return { value: value.trim() };
}

function validateOptionalElectronStringArray(
  input: InputRecord,
  fieldName: "allow" | "app_args" | "deny",
): ValueValidationResult<string[]> {
  const value = input[fieldName];
  if (value === undefined) return {};
  if (!isStringArray(value) || value.some((item) => item.trim().length === 0)) {
    return { error: `electron.${fieldName} must be an array of non-empty strings when provided.` };
  }
  return { value: value.map((item) => item.trim()) };
}

function validateOptionalElectronEnum<const Values extends readonly string[]>(
  input: InputRecord,
  fieldName: string,
  values: Values,
): ValueValidationResult<Values[number]> {
  const value = input[fieldName];
  if (value === undefined) return {};
  if (!isOneOf(value, values)) {
    return { error: `electron.${fieldName} must be one of: ${values.join(", ")}.` };
  }
  return { value };
}

function getReservedElectronAppArg(appArgs: string[] | undefined): string | undefined {
  return appArgs?.find((arg) => {
    const trimmed = arg.trim();
    return (
      trimmed === "--" ||
      AGENT_BROWSER_ELECTRON_RESERVED_APP_ARGS.some(
        (reserved) => trimmed === reserved || trimmed.startsWith(`${reserved}=`),
      )
    );
  });
}

function validateElectronLaunchAppArgs(appArgs: string[] | undefined): string | undefined {
  const reservedArg = getReservedElectronAppArg(appArgs);
  return reservedArg
    ? `electron.app_args must not include wrapper-owned launch flag ${reservedArg}.`
    : undefined;
}

function validateOptionalElectronPositiveInteger(
  input: InputRecord,
  fieldName: "max_results" | "timeout_ms",
): ValueValidationResult<number> {
  const value = input[fieldName];
  if (value === undefined) return {};
  if (!isNumber(value) || !Number.isInteger(value) || value <= 0) {
    return { error: `electron.${fieldName} must be a positive integer when provided.` };
  }
  return { value };
}

function onlyAllowedElectronFields(
  input: InputRecord,
  action: string,
  allowedFields: ReadonlySet<string>,
): string | undefined {
  const unsupportedField = Object.keys(input).find((fieldName) => !allowedFields.has(fieldName));
  return unsupportedField
    ? `electron.${action} does not support electron.${unsupportedField}.`
    : undefined;
}

type ElectronCompilationResult = CompilationResult<CompiledAgentBrowserElectron>;

type ElectronAction = (typeof AGENT_BROWSER_ELECTRON_ACTIONS)[number];

const ELECTRON_STRING_FIELDS = [
  "query",
  "app_path",
  "app_name",
  "bundle_id",
  "executable_path",
  "launch_id",
] as const;

const ELECTRON_LAUNCH_FIELDS: ReadonlySet<string> = new Set([
  "action",
  "allow",
  "app_args",
  "app_name",
  "app_path",
  "bundle_id",
  "deny",
  "executable_path",
  "handoff",
  "target_type",
  "timeout_ms",
]);

const ELECTRON_SESSION_FIELDS: ReadonlySet<string> = new Set([
  "action",
  "all",
  "launch_id",
  "timeout_ms",
]);

const ELECTRON_LAUNCH_TARGET_FIELDS = [
  "app_path",
  "app_name",
  "bundle_id",
  "executable_path",
] as const;

function getElectronFieldValidationError(input: InputRecord): string | undefined {
  const validations = [
    ...ELECTRON_STRING_FIELDS.map(
      (fieldName) => () => validateOptionalNonEmptyString(input, fieldName).error,
    ),
    ...(["app_args", "allow", "deny"] as const).map(
      (fieldName) => () => validateOptionalElectronStringArray(input, fieldName).error,
    ),
    () => validateOptionalElectronEnum(input, "handoff", AGENT_BROWSER_ELECTRON_HANDOFFS).error,
    () =>
      validateOptionalElectronEnum(input, "target_type", AGENT_BROWSER_ELECTRON_TARGET_TYPES).error,
    () => validateOptionalElectronPositiveInteger(input, "max_results").error,
    () => validateOptionalElectronPositiveInteger(input, "timeout_ms").error,
  ];
  for (const validate of validations) {
    const error = validate();
    if (error) return error;
  }
  if (input.all !== undefined && input.all !== true) {
    return "electron.all must be true when provided.";
  }
  return undefined;
}

function findUnsupportedField(
  input: InputRecord,
  allowedFields: ReadonlySet<string>,
): string | undefined {
  return Object.keys(input).find((fieldName) => !allowedFields.has(fieldName));
}

function compileElectronList(input: InputRecord): ElectronCompilationResult {
  const unsupportedListField = findUnsupportedField(input, AGENT_BROWSER_ELECTRON_LIST_FIELDS);
  if (unsupportedListField) {
    return {
      error: `electron.list only supports query and max_results; remove electron.${unsupportedListField}.`,
    };
  }
  return {
    compiled: {
      action: "list",
      maxResults: validateOptionalElectronPositiveInteger(input, "max_results").value,
      query: validateOptionalNonEmptyString(input, "query").value,
    },
  };
}

function compileElectronProbe(input: InputRecord): ElectronCompilationResult {
  const unsupportedProbeField = findUnsupportedField(input, AGENT_BROWSER_ELECTRON_PROBE_FIELDS);
  if (unsupportedProbeField) {
    return {
      error: `electron.probe only supports action, launch_id, and timeout_ms; remove electron.${unsupportedProbeField}.`,
    };
  }
  const launchId = validateOptionalNonEmptyString(input, "launch_id").value;
  const timeoutMs = validateOptionalElectronPositiveInteger(input, "timeout_ms").value;
  const compiled: CompiledAgentBrowserElectron = { action: "probe" };
  if (launchId) compiled.launchId = launchId;
  if (timeoutMs) compiled.timeoutMs = timeoutMs;
  return { compiled };
}

function compileElectronLaunch(input: InputRecord): ElectronCompilationResult {
  const unsupportedFieldError = onlyAllowedElectronFields(input, "launch", ELECTRON_LAUNCH_FIELDS);
  if (unsupportedFieldError) return { error: unsupportedFieldError };
  const appArgs = validateOptionalElectronStringArray(input, "app_args").value;
  const appArgsError = validateElectronLaunchAppArgs(appArgs);
  if (appArgsError) return { error: appArgsError };
  const providedTargets = ELECTRON_LAUNCH_TARGET_FIELDS.filter(
    (fieldName) => input[fieldName] !== undefined,
  );
  if (providedTargets.length !== 1) {
    return {
      error:
        "electron.launch requires exactly one of app_path, app_name, bundle_id, or executable_path.",
    };
  }
  return {
    compiled: {
      action: "launch",
      allow: validateOptionalElectronStringArray(input, "allow").value,
      appArgs,
      deny: validateOptionalElectronStringArray(input, "deny").value,
      appName: validateOptionalNonEmptyString(input, "app_name").value,
      appPath: validateOptionalNonEmptyString(input, "app_path").value,
      bundleId: validateOptionalNonEmptyString(input, "bundle_id").value,
      executablePath: validateOptionalNonEmptyString(input, "executable_path").value,
      handoff:
        validateOptionalElectronEnum(input, "handoff", AGENT_BROWSER_ELECTRON_HANDOFFS).value ??
        "snapshot",
      targetType:
        validateOptionalElectronEnum(input, "target_type", AGENT_BROWSER_ELECTRON_TARGET_TYPES)
          .value ?? "page",
      timeoutMs: validateOptionalElectronPositiveInteger(input, "timeout_ms").value,
    },
  };
}

function compileElectronSessionAction(
  input: InputRecord,
  action: Exclude<ElectronAction, "launch" | "list" | "probe">,
): ElectronCompilationResult {
  const unsupportedFieldError = onlyAllowedElectronFields(input, action, ELECTRON_SESSION_FIELDS);
  if (unsupportedFieldError) return { error: unsupportedFieldError };
  if (input.all === true && input.launch_id !== undefined) {
    return { error: `electron.${action} accepts launch_id or all, not both.` };
  }
  return {
    compiled: {
      action,
      all: input.all === true || undefined,
      launchId: validateOptionalNonEmptyString(input, "launch_id").value,
      timeoutMs: validateOptionalElectronPositiveInteger(input, "timeout_ms").value,
    },
  };
}

export function compileAgentBrowserElectron(input: RuntimeValue): ElectronCompilationResult {
  if (!isInputRecord(input)) return { error: "electron must be an object." };
  const action = input.action;
  if (!isOneOf(action, AGENT_BROWSER_ELECTRON_ACTIONS)) {
    return {
      error: `electron.action must be one of: ${AGENT_BROWSER_ELECTRON_ACTIONS.join(", ")}.`,
    };
  }
  const fieldError = getElectronFieldValidationError(input);
  if (fieldError) return { error: fieldError };
  if (action === "list") return compileElectronList(input);
  if (action === "probe") return compileElectronProbe(input);
  if (action === "launch") return compileElectronLaunch(input);
  return compileElectronSessionAction(input, action);
}
