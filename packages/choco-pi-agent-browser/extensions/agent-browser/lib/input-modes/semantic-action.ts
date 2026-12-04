import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import {
  type CompilationResult,
  type InputRecord,
  type InputValue,
  getSelectValues,
  isInputRecord,
  isNonEmptyString,
  isOneOf,
  isString,
} from "./shared.ts";
import {
  AGENT_BROWSER_SEMANTIC_ACTIONS,
  AGENT_BROWSER_SEMANTIC_LOCATORS,
  type AgentBrowserSemanticActionName,
  type AgentBrowserSemanticLocator,
  type CompiledAgentBrowserSemanticAction,
} from "./types.ts";

export function getCompiledSemanticActionCommandIndex(
  compiled: CompiledAgentBrowserSemanticAction,
): number {
  return compiled.args[0] === "--session" ? 2 : 0;
}

export function getCompiledSemanticActionSessionPrefix(
  compiled: CompiledAgentBrowserSemanticAction,
): string[] {
  const commandIndex = getCompiledSemanticActionCommandIndex(compiled);
  return commandIndex > 0 ? compiled.args.slice(0, commandIndex) : [];
}

export function isCompiledSemanticActionFindCommand(
  compiled: CompiledAgentBrowserSemanticAction | undefined,
): boolean {
  if (!compiled || compiled.action === "select") return false;
  return compiled.args[getCompiledSemanticActionCommandIndex(compiled)] === "find";
}

type SemanticActionResult = CompilationResult<CompiledAgentBrowserSemanticAction>;

interface SemanticActionFields {
  action: AgentBrowserSemanticActionName;
  input: InputRecord;
  locator: InputValue;
  name: InputValue;
  role: InputValue;
  selector: InputValue;
  sessionPrefix: string[];
  text: InputValue;
  value: InputValue;
  values: InputValue;
}

function getSemanticTextError(
  action: AgentBrowserSemanticActionName,
  text: InputValue,
): string | undefined {
  if (text !== undefined && !isString(text)) {
    return "semantic_action.text must be a string when provided.";
  }
  if (action === "fill" && (!isString(text) || text.length === 0)) {
    return `semantic_action.text is required for ${action}.`;
  }
  if (action !== "fill" && text !== undefined) {
    return "semantic_action.text is only supported for fill actions.";
  }
  return undefined;
}

function compileSelectorSelect(
  fields: SemanticActionFields,
  selector: string,
): SemanticActionResult {
  if (fields.locator !== undefined || fields.role !== undefined || fields.name !== undefined) {
    return {
      error:
        "semantic_action.selector cannot be combined with locator, role, or name for select; use selector plus value/values, or locator fields plus values.",
    };
  }
  const selectedValues = getSelectValues(fields.input, "semantic_action");
  if ("error" in selectedValues) return { error: selectedValues.error };
  const args = [...fields.sessionPrefix, "select", selector, ...selectedValues.values];
  return { compiled: { action: "select", selector, values: selectedValues.values, args } };
}

function compileRoleSelect(fields: SemanticActionFields): SemanticActionResult {
  const { name, role } = fields;
  if (!isString(role) || !/^(?:combobox|listbox)$/i.test(role)) {
    return {
      error: "semantic_action.role must be combobox or listbox for locator=role select.",
    };
  }
  if (!isNonEmptyString(name)) {
    return { error: "semantic_action.name is required for locator=role select." };
  }
  const optionValues = getSelectValues(
    { value: fields.value, values: fields.values },
    "semantic_action",
  );
  if ("error" in optionValues) return { error: optionValues.error };
  const args = [
    ...fields.sessionPrefix,
    "find",
    "role",
    role,
    "select",
    ...optionValues.values,
    "--name",
    name,
  ];
  return { compiled: { action: "select", locator: "role", values: optionValues.values, args } };
}

function compileLabelSelect(fields: SemanticActionFields): SemanticActionResult {
  const { value } = fields;
  if (!isNonEmptyString(value)) {
    return {
      error: "semantic_action.value must be the accessible label text for locator=label select.",
    };
  }
  if (fields.role !== undefined || fields.name !== undefined) {
    return { error: "semantic_action.role and name are only supported for locator=role select." };
  }
  const optionValues = getSelectValues({ values: fields.values }, "semantic_action");
  if ("error" in optionValues) {
    return {
      error: optionValues.error.includes("required")
        ? "semantic_action.values is required for locator=label select (value is the label text)."
        : optionValues.error,
    };
  }
  const args = [...fields.sessionPrefix, "find", "label", value, "select", ...optionValues.values];
  return { compiled: { action: "select", locator: "label", values: optionValues.values, args } };
}

function compileSelectAction(fields: SemanticActionFields): SemanticActionResult {
  const { locator, selector } = fields;
  if (fields.text !== undefined) {
    return {
      error:
        "semantic_action.text is not supported for select; use value or values for option values.",
    };
  }
  if (isNonEmptyString(selector)) return compileSelectorSelect(fields, selector);
  if (selector !== undefined) {
    return { error: "semantic_action.selector must be a non-empty string when provided." };
  }
  if (locator === undefined) {
    return {
      error: "semantic_action.selector or semantic_action.locator is required for select.",
    };
  }
  if (locator === "role") return compileRoleSelect(fields);
  if (locator === "label") return compileLabelSelect(fields);
  return {
    error:
      "semantic_action select locator must be role or label; use selector plus value/values for other targets.",
  };
}

function compileDirectSelectorAction(fields: SemanticActionFields): SemanticActionResult {
  const { action, selector, text } = fields;
  if (!isNonEmptyString(selector)) {
    return { error: "semantic_action.selector must be a non-empty string when provided." };
  }
  const hasLocatorFields = [fields.locator, fields.value, fields.role, fields.name].some(
    (field) => field !== undefined,
  );
  if (hasLocatorFields) {
    return {
      error:
        "semantic_action.selector cannot be combined with locator, value, role, or name; use selector for a direct click/check/fill target or locator fields for find-based actions.",
    };
  }
  const textError = getSemanticTextError(action, text);
  if (textError) return { error: textError };
  const directArgs = [...fields.sessionPrefix, action, selector];
  if (action === "fill" && isString(text)) directArgs.push(text);
  return { compiled: { action, selector, args: directArgs } };
}

function getLocatorFieldError(fields: SemanticActionFields): string | undefined {
  if (fields.value !== undefined && !isNonEmptyString(fields.value)) {
    return "semantic_action.value must be a non-empty string when provided.";
  }
  if (fields.role !== undefined && !isNonEmptyString(fields.role)) {
    return "semantic_action.role must be a non-empty string when provided.";
  }
  return undefined;
}

function getLocatorRoleNameError(
  fields: SemanticActionFields,
  locator: AgentBrowserSemanticLocator,
): string | undefined {
  const { name, role, value } = fields;
  if (role !== undefined && locator !== "role") {
    return "semantic_action.role is only supported for locator=role.";
  }
  if (role !== undefined && value !== undefined && role !== value) {
    return "semantic_action.role must match value when both are provided for locator=role.";
  }
  if (name !== undefined && (locator !== "role" || !isNonEmptyString(name))) {
    return "semantic_action.name is only supported as a non-empty string for locator=role.";
  }
  return undefined;
}

function compileLocatorAction(fields: SemanticActionFields): SemanticActionResult {
  const { action, locator, name, role, text } = fields;
  if (!isOneOf(locator, AGENT_BROWSER_SEMANTIC_LOCATORS)) {
    return {
      error: `semantic_action.locator must be one of: ${AGENT_BROWSER_SEMANTIC_LOCATORS.join(", ")}.`,
    };
  }
  const fieldError = getLocatorFieldError(fields);
  if (fieldError) return { error: fieldError };
  const locatorValue = locator === "role" && isString(role) ? role : fields.value;
  if (!isNonEmptyString(locatorValue)) {
    return {
      error:
        locator === "role"
          ? "semantic_action.value or semantic_action.role must be a non-empty string for locator=role."
          : "semantic_action.value must be a non-empty string.",
    };
  }
  const constraintError =
    getSemanticTextError(action, text) ?? getLocatorRoleNameError(fields, locator);
  if (constraintError) return { error: constraintError };
  const args = [...fields.sessionPrefix, "find", locator, locatorValue, action];
  if (action === "fill" && isString(text)) {
    args.push(text);
  }
  if (locator === "role" && isString(name)) {
    args.push("--name", name);
  }
  return { compiled: { action, locator, args } };
}

function getSemanticActionName(input: InputRecord): InputValue {
  const rawName = input.name;
  return isString(rawName) && rawName.trim().length === 0 ? undefined : rawName;
}

export function compileAgentBrowserSemanticAction(input: RuntimeValue): SemanticActionResult {
  if (!isInputRecord(input)) {
    return { error: "semantic_action must be an object." };
  }
  const { action, session } = input;
  if (!isOneOf(action, AGENT_BROWSER_SEMANTIC_ACTIONS)) {
    return {
      error: `semantic_action.action must be one of: ${AGENT_BROWSER_SEMANTIC_ACTIONS.join(", ")}.`,
    };
  }
  if (session !== undefined && !isNonEmptyString(session)) {
    return { error: "semantic_action.session must be a non-empty string when provided." };
  }
  const fields: SemanticActionFields = {
    action,
    input,
    locator: input.locator,
    name: getSemanticActionName(input),
    role: input.role,
    selector: input.selector,
    sessionPrefix: isString(session) ? ["--session", session] : [],
    text: input.text,
    value: input.value,
    values: input.values,
  };
  if (action === "select") return compileSelectAction(fields);
  if (fields.values !== undefined) {
    return { error: "semantic_action.values is only supported for select actions." };
  }
  if (fields.selector !== undefined) return compileDirectSelectorAction(fields);
  return compileLocatorAction(fields);
}
