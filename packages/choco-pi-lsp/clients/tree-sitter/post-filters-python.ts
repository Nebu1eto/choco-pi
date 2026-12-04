import { containsYieldInFunctionBody, hasChildToken } from "./post-filter-helpers.ts";
import {
  failOpen,
  stripQuotes,
  type PostFilterContext,
  type PostFilterTable,
} from "./post-filter-context.ts";
import type { TreeSitterNode } from "./shared.ts";

const RE_PATTERN_FUNCTIONS = /^(compile|match|search|fullmatch|findall|finditer|sub|subn|split)$/;

const OPEN_MODE_CHARACTERS = /^[rwxabt+]+$/;

const VALID_FILE_MODE = /^[rwax][bt]?\+?$/;

const PERCENT_PLACEHOLDER = /%(?:\([^)]+\))?[#0\- +]*\d*(?:\.\d+)?[hlL]?[diouxXeEfFgGcrs%]/g;

const PUBLIC_POLICY_PATTERNS = [
  /"Principal"\s*:\s*"\*"/,
  /"Principal"\s*:\s*\{\s*"AWS"\s*:\s*"\*"\s*\}/,
  /"Effect"\s*:\s*"Allow"[\s\S]*?"Action"\s*:\s*"\*"[\s\S]*?"Resource"\s*:\s*"\*"/,
  /"Principal"\s*:\s*"\*"/,
];

const SPECIAL_METHOD_ARITY: ReadonlyMap<string, number> = new Map([
  ["__del__", 0],
  ["__repr__", 0],
  ["__str__", 0],
  ["__hash__", 0],
  ["__bool__", 0],
  ["__len__", 0],
  ["__eq__", 1],
  ["__lt__", 1],
  ["__le__", 1],
  ["__gt__", 1],
  ["__ge__", 1],
  ["__ne__", 1],
]);

const IN_OPERATOR_UNSUPPORTED_TYPES = ["none", "true", "false", "integer", "float"];

const TORCHSCRIPT_DECORATOR = /^@(torch\.jit\.script|jit\.script)$/;

function isMimetypeOrDownloadNameKeyword(node: TreeSitterNode): boolean {
  if (node.type !== "keyword_argument") return false;
  const name = node.childForFieldName?.("name")?.text;
  return name === "mimetype" || name === "download_name";
}

function lacksMimetypeAndDownloadName({ captures }: PostFilterContext): boolean {
  const firstArg = captures.FIRST_ARG;
  if (!firstArg) return true;
  if (firstArg.type === "string") return false;
  const args = firstArg.parent;
  if (!args) return true;
  return !(args.children ?? []).some(isMimetypeOrDownloadNameKeyword);
}

function isGeneratorWithValuedReturn({ core, captures }: PostFilterContext): boolean {
  const returnNode = captures.RETURN;
  const functionNode =
    captures.FUNCTION ??
    (returnNode ? core.navigator.findParent(returnNode, ["function_definition"]) : undefined);
  if (!functionNode) return false;
  if (hasChildToken(functionNode, "async")) return false;
  return containsYieldInFunctionBody(functionNode);
}

function isBareExcept({ captures }: PostFilterContext): boolean {
  const clauseNode = captures.CLAUSE;
  if (!clauseNode) return true;
  return !clauseNode.children.some(
    (child: TreeSitterNode) => child.isNamed && child.type !== "block",
  );
}

function constructsThread({ captures }: PostFilterContext): boolean {
  const mod = captures.MOD?.text ?? "";
  const fn = captures.FN?.text ?? "";
  return mod === "threading" && fn === "Thread";
}

function compilesRegexFromIdentifier({ captures }: PostFilterContext): boolean {
  if ((captures.MOD?.text ?? "") !== "re") return false;
  if (!RE_PATTERN_FUNCTIONS.test(captures.FUNC?.text ?? "")) return false;
  const argsNode = captures.ARGS;
  if (!argsNode) return false;
  const firstNamed = (argsNode.children ?? []).find((child: TreeSitterNode) => child.isNamed);
  return firstNamed?.type === "identifier";
}

function isInvalidOpenMode({ captures }: PostFilterContext): boolean {
  const modeNode = captures.MODE;
  if (!modeNode) return false;
  const mode = stripQuotes(modeNode.text ?? "");
  if (mode.length <= 1) return false;
  if (!OPEN_MODE_CHARACTERS.test(mode)) return true;
  return !VALID_FILE_MODE.test(mode);
}

function isValuedReturn(node: TreeSitterNode): boolean {
  return (
    node.type === "return_statement" &&
    node.children.some((child: TreeSitterNode) => child.isNamed && child.type !== "comment")
  );
}

function returnsValueWithStatus204({ captures }: PostFilterContext): boolean {
  const funcNode = captures.FUNC;
  const valNode = captures.VAL;
  if (!funcNode || !valNode) return false;
  if (Number(valNode.text ?? 0) !== 204) return false;
  const queue: TreeSitterNode[] = [funcNode];
  while (queue.length > 0) {
    const node = queue.shift();
    if (!node) break;
    if (isValuedReturn(node)) return true;
    if (node.children) queue.push(...node.children);
  }
  return false;
}

interface PercentPlaceholders {
  count: number;
  namedKeys: string[];
}

function percentPlaceholders(format: string): PercentPlaceholders {
  let count = 0;
  const namedKeys: string[] = [];
  for (const placeholder of format.match(PERCENT_PLACEHOLDER) ?? []) {
    if (placeholder === "%%") continue;
    count++;
    const named = /^%\(([^)]+)\)/.exec(placeholder);
    if (named) namedKeys.push(named[1]);
  }
  return { count, namedKeys };
}

function dictionaryKeys(dictionary: TreeSitterNode): string[] {
  const keys: string[] = [];
  for (const child of dictionary.children ?? []) {
    if (child.type === "pair" && child.children?.[0]) {
      keys.push(stripQuotes(child.children[0].text ?? ""));
    }
  }
  return keys;
}

function namedPlaceholdersMismatch(namedKeys: string[], argsNode: TreeSitterNode): boolean {
  if (argsNode.type !== "dictionary") return true;
  const keys = dictionaryKeys(argsNode);
  return namedKeys.some((key) => !keys.includes(key));
}

function hasFormatArityMismatch({ captures }: PostFilterContext): boolean {
  const formatNode = captures.FORMAT;
  const argsNode = captures.ARGS;
  if (!formatNode || !argsNode) return false;
  const { count, namedKeys } = percentPlaceholders(stripQuotes(formatNode.text ?? ""));
  if (namedKeys.length > 0) return namedPlaceholdersMismatch(namedKeys, argsNode);
  if (argsNode.type !== "tuple") return false;
  const argCount = (argsNode.children ?? []).filter(
    (child: TreeSitterNode) => child.isNamed,
  ).length;
  return argCount !== count;
}

function grantsPublicAccess({ captures }: PostFilterContext): boolean {
  const policyNode = captures.POLICY;
  if (!policyNode) return false;
  const text = policyNode.text ?? "";
  return PUBLIC_POLICY_PATTERNS.some((pattern) => pattern.test(text));
}

function slotsAssignment(statement: TreeSitterNode): TreeSitterNode | undefined {
  if (statement.type !== "expression_statement") return undefined;
  const assignment = statement.children?.find(
    (child: TreeSitterNode) => child.type === "assignment",
  );
  if (!assignment) return undefined;
  const lhsText = (assignment.children?.[0]?.text ?? "").trim();
  return lhsText === "__slots__" ? assignment : undefined;
}

function slotNamesFromValue(value: TreeSitterNode): string[] {
  if (value.type === "string") {
    const slot = stripQuotes(value.text ?? "");
    return slot ? [slot] : [];
  }
  if (value.type !== "tuple" && value.type !== "list") return [];
  return (value.children ?? [])
    .filter((element) => element.isNamed && element.type === "string")
    .map((element) => stripQuotes(element.text ?? ""));
}

function extractSlots(classNode: TreeSitterNode): string[] | null {
  if (!(classNode.text ?? "").includes("__slots__")) return null;
  const body = classNode.children?.find((child: TreeSitterNode) => child.type === "block");
  if (!body) return null;
  for (const statement of body.children ?? []) {
    const value = slotsAssignment(statement)?.children?.[2];
    if (value) return slotNamesFromValue(value);
  }
  return [];
}

function enclosingClassDefinition(node: TreeSitterNode): TreeSitterNode | null {
  let parent = node.parent;
  while (parent && parent.type !== "class_definition") {
    parent = parent.parent;
  }
  return parent;
}

function assignsAttributeOutsideSlots({ captures }: PostFilterContext): boolean {
  const selfNode = captures.SELF;
  const attrNode = captures.ATTR;
  const methodNode = captures.METHOD;
  if (!selfNode || !attrNode || !methodNode) return false;
  if (selfNode.text !== "self") return false;
  const attrName = attrNode.text ?? "";
  const classNode = enclosingClassDefinition(methodNode);
  if (!classNode) return false;
  const slots = extractSlots(classNode);
  if (slots === null || slots.length === 0) return false;
  return !slots.includes(attrName);
}

function isPositionalParameter(param: TreeSitterNode): boolean {
  if (param.type !== "identifier" && param.type !== "typed_parameter") return false;
  return !param.text.includes("=");
}

function hasWrongSpecialMethodArity({ captures }: PostFilterContext): boolean {
  const nameNode = captures.NAME;
  const paramsNode = captures.PARAMS;
  if (!nameNode || !paramsNode) return false;
  const expectedCount = SPECIAL_METHOD_ARITY.get(nameNode.text ?? "");
  if (expectedCount === undefined) return false;
  const paramCount = (paramsNode.children ?? []).filter(isPositionalParameter).length;
  return paramCount !== expectedCount + 1;
}

function hasEmptyExceptBody({ captures }: PostFilterContext): boolean {
  const bodyNode = captures.BODY;
  if (!bodyNode) return true;
  return !bodyNode.children.some(
    (child: TreeSitterNode) =>
      child.isNamed && child.type !== "pass_statement" && child.type !== "comment",
  );
}

function testsMembershipInUnsupportedType({ captures }: PostFilterContext): boolean {
  const target = captures.TARGET;
  if (!target) return false;
  return IN_OPERATOR_UNSUPPORTED_TYPES.includes(target.type);
}

function isTorchScriptDecorated(node: TreeSitterNode | null | undefined): boolean {
  const decorated = node?.parent;
  if (decorated?.type !== "decorated_definition") return false;
  return (decorated.children ?? []).some(
    (child: TreeSitterNode) =>
      child.type === "decorator" && TORCHSCRIPT_DECORATOR.test(child.text ?? ""),
  );
}

function callsSuperInTorchScript({ core, captures }: PostFilterContext): boolean {
  const call = captures.CALL;
  if (!call) return false;
  const methodNode = core.navigator.findParent(call, ["function_definition"]);
  if (!methodNode) return false;
  const classNode = core.navigator.findParent(methodNode, ["class_definition"]);
  return isTorchScriptDecorated(methodNode) || isTorchScriptDecorated(classNode);
}

function isSplatPattern(param: TreeSitterNode): boolean {
  return param.type === "list_splat_pattern" || param.type === "dictionary_splat_pattern";
}

function hasTooFewExitParameters({ captures }: PostFilterContext): boolean {
  const params = captures.PARAMS;
  if (!params) return true;
  const named = (params.children ?? []).filter((child: TreeSitterNode) => child.isNamed);
  if (named.some(isSplatPattern)) return false;
  return named.length < 4;
}

export const PYTHON_POST_FILTERS: PostFilterTable = {
  missing_mimetype_and_download_name: failOpen(lacksMimetypeAndDownloadName),
  is_generator_with_valued_return: isGeneratorWithValuedReturn,
  bare_except_only: isBareExcept,
  eq_mod_fn: constructsThread,
  regex_first_arg_identifier: compilesRegexFromIdentifier,
  open_mode_invalid: isInvalidOpenMode,
  status_204_with_value_return: returnsValueWithStatus204,
  format_arity_mismatch: hasFormatArityMismatch,
  aws_policy_public: grantsPublicAccess,
  slots_attribute_mismatch: assignsAttributeOutsideSlots,
  special_method_arity: hasWrongSpecialMethodArity,
  python_empty_except: hasEmptyExceptBody,
  check_in_operator_types: testsMembershipInUnsupportedType,
  torchscript_super_call: callsSuperInTorchScript,
  exit_params_insufficient: hasTooFewExitParameters,
};
