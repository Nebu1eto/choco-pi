import { isObjectRecord } from "../runtime-guards.ts";
import {
  bindingNames,
  bodyHasLoopExit,
  hasFallthroughMarker,
  nextSiblingIsSwitchLabel,
  statementTerminates,
  switchCaseBodyStatements,
} from "./post-filter-helpers.ts";
import {
  failOpen,
  reportPostFilterFailure,
  type PostFilterContext,
  type PostFilterTable,
} from "./post-filter-context.ts";
import { NO_NESTED_ANCHOR_VISIT_CAP, type TreeSitterNode } from "./shared.ts";

const INTERPOLATED_IDENTIFIER = /^\$\{\s*([A-Za-z_$][\w$]*)\s*\}$/;

const CHAI_PROPERTY_ASSERTIONS = new Set([
  "true",
  "false",
  "null",
  "undefined",
  "empty",
  "NaN",
  "finite",
  "exist",
  "arguments",
  "extensible",
  "sealed",
  "frozen",
  "locked",
]);

type AnchorWalk = "anchor" | "none" | "cap-exceeded";

interface VisitBudget {
  visited: number;
}

function isAnchorElement(node: TreeSitterNode): boolean {
  if (node.type !== "jsx_element") return false;
  const opening =
    node.childForFieldName?.("open_tag") ??
    node.children?.find((child) => child.type === "jsx_opening_element");
  const name =
    opening?.childForFieldName?.("name") ??
    opening?.children?.find((child) => child.type === "identifier");
  return name?.text === "a";
}

function walkAncestorsForAnchor(element: TreeSitterNode, budget: VisitBudget): AnchorWalk {
  let ancestor = element.parent;
  while (ancestor) {
    if (++budget.visited > NO_NESTED_ANCHOR_VISIT_CAP) return "cap-exceeded";
    if (isAnchorElement(ancestor)) return "anchor";
    ancestor = ancestor.parent;
  }
  return "none";
}

function walkDescendantsForAnchor(element: TreeSitterNode, budget: VisitBudget): AnchorWalk {
  const pending = [...(element.children ?? [])];
  while (pending.length > 0) {
    const node = pending.pop();
    if (!node) continue;
    if (++budget.visited > NO_NESTED_ANCHOR_VISIT_CAP) return "cap-exceeded";
    if (isAnchorElement(node)) return "anchor";
    pending.push(...(node.children ?? []));
  }
  return "none";
}

function startsNestedAnchorChain({ core, postFilter, captures }: PostFilterContext): boolean {
  const outer = captures.OUTER_ELEMENT;
  if (!outer) {
    reportPostFilterFailure(core, postFilter, "missing OUTER_ELEMENT capture");
    return true;
  }
  const budget: VisitBudget = { visited: 0 };
  const ancestors = walkAncestorsForAnchor(outer, budget);
  if (ancestors === "cap-exceeded") {
    const reason = `ancestor walk exceeded ${NO_NESTED_ANCHOR_VISIT_CAP} nodes`;
    reportPostFilterFailure(core, postFilter, reason);
    return true;
  }
  if (ancestors === "anchor") return false;
  const descendants = walkDescendantsForAnchor(outer, budget);
  if (descendants === "cap-exceeded") {
    const reason = `descendant walk exceeded ${NO_NESTED_ANCHOR_VISIT_CAP} nodes`;
    reportPostFilterFailure(core, postFilter, reason);
    return true;
  }
  return descendants === "anchor";
}

function hasNestedAnchorChain(context: PostFilterContext): boolean {
  try {
    return startsNestedAnchorChain(context);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const detail = reason ? `: ${reason}` : "";
    reportPostFilterFailure(context.core, context.postFilter, `tree walk failed${detail}`);
    return true;
  }
}

function isRequiredPositionalParameter(param: TreeSitterNode): boolean {
  if (param.type !== "required_parameter") return false;
  if (param.text.includes("=")) return false;
  return !param.children?.some((child: TreeSitterNode) => child.text === "?");
}

function hasManyParameters({ captures, params }: PostFilterContext): boolean {
  const paramsNode = captures.PARAMS;
  if (!paramsNode) return true;
  const paramCount = paramsNode.children.filter(isRequiredPositionalParameter).length;
  const minParams = isObjectRecord(params) ? params.min_params : undefined;
  return paramCount >= Number(minParams ?? 6);
}

function isEmptySwitchCase({ captures }: PostFilterContext): boolean {
  const caseNode = captures.CASE;
  if (!caseNode) return false;
  if (switchCaseBodyStatements(caseNode).length > 0) return false;
  return !nextSiblingIsSwitchLabel(caseNode);
}

function lacksLoopExit({ captures }: PostFilterContext): boolean {
  const bodyNode = captures.BODY;
  if (!bodyNode) return false;
  return !bodyHasLoopExit(bodyNode, false);
}

function reusesParameterName({ captures }: PostFilterContext): boolean {
  const first = bindingNames(captures.PARAM1);
  const second = bindingNames(captures.NAME);
  return [...first].some((name) => second.has(name));
}

function fallsThroughCase({ captures }: PostFilterContext): boolean {
  const caseNode = captures.CASE;
  if (!caseNode) return false;
  if (hasFallthroughMarker(caseNode)) return false;
  const body = switchCaseBodyStatements(caseNode);
  if (body.length === 0) return false;
  return !statementTerminates(body[body.length - 1]);
}

function mixesAwaitWithPromiseChains({ captures }: PostFilterContext): boolean {
  const bodyNode = captures.BODY;
  if (!bodyNode) return true;
  const bodyText = bodyNode.text;
  return bodyText.includes("await") && /\.\s*(then|catch)\s*\(/.test(bodyText);
}

function lacksSuperConstructorCall({ captures }: PostFilterContext): boolean {
  const bodyNode = captures.BODY;
  if (!bodyNode) return true;
  return !/(?<!\/\/.*)super\s*\(/.test(bodyNode.text);
}

function nameMatchesParam({ captures }: PostFilterContext): boolean {
  const nameNode = captures.NAME;
  const paramNode = captures.PARAM;
  return !!nameNode && !!paramNode && nameNode.text === paramNode.text;
}

interface IdentifierWrite {
  row: number;
  valueText: string | undefined;
}

function identifierWrite(node: TreeSitterNode, identifier: string): IdentifierWrite | undefined {
  if (node.type === "variable_declarator") {
    if (node.childForFieldName?.("name")?.text !== identifier) return undefined;
    return { row: node.startPosition.row, valueText: node.childForFieldName?.("value")?.text };
  }
  if (node.type !== "assignment_expression") return undefined;
  const left = node.childForFieldName?.("left");
  if (left?.type !== "identifier" || left.text !== identifier) return undefined;
  return { row: node.startPosition.row, valueText: node.childForFieldName?.("right")?.text };
}

function lastWriteBefore(
  rootNode: TreeSitterNode,
  identifier: string,
  useRow: number,
): IdentifierWrite | undefined {
  let lastWrite: IdentifierWrite | undefined;
  const stack: TreeSitterNode[] = [rootNode];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    const write = identifierWrite(node, identifier);
    if (write && write.row < useRow && write.row >= (lastWrite?.row ?? -1)) lastWrite = write;
    stack.push(...node.children);
  }
  return lastWrite;
}

function hasEscapeSignal(text: string): boolean {
  return /\b(?:escape|Escape)\w*\s*\(/.test(text) || /\.\s*replace\s*\(\s*\//.test(text);
}

function interpolatesUnescapedIdentifier({ captures, rootNode }: PostFilterContext): boolean {
  const interpolationNode = captures.INTERPOLATION;
  const interpolation = interpolationNode?.text ?? "";
  const identifier = INTERPOLATED_IDENTIFIER.exec(interpolation)?.[1];
  if (!identifier || !rootNode || !interpolationNode) return true;
  const lastWrite = lastWriteBefore(rootNode, identifier, interpolationNode.startPosition.row);
  return lastWrite?.valueText === undefined || !hasEscapeSignal(lastWrite.valueText);
}

function isStatementBoundary(node: TreeSitterNode): boolean {
  return node.type === "expression_statement" || node.type === "return_statement";
}

function memberChainEndsWithoutCall(start: TreeSitterNode): boolean {
  let current = start;
  let lastPropertyName: string | null = null;
  while (current.type === "member_expression") {
    const propNode = current.children?.find(
      (child: TreeSitterNode) => child.type === "property_identifier",
    );
    if (propNode) lastPropertyName = propNode.text;
    const parent = current.parent;
    if (!parent) return false;
    if (isStatementBoundary(parent)) {
      return !(lastPropertyName && CHAI_PROPERTY_ASSERTIONS.has(lastPropertyName));
    }
    if (parent.type === "call_expression") return false;
    current = parent;
  }
  return false;
}

function isIncompleteAssertion({ captures }: PostFilterContext): boolean {
  const expectCall = captures.EXPECT?.parent;
  if (!expectCall) return false;
  const consumer = expectCall.parent;
  if (!consumer) return false;
  if (isStatementBoundary(consumer)) return true;
  return memberChainEndsWithoutCall(consumer);
}

function isDetachedAsyncCall({ captures }: PostFilterContext): boolean {
  return /(Async$|fetch$|request$)/.test(captures.FN?.text ?? "");
}

export const JAVASCRIPT_POST_FILTERS: PostFilterTable = {
  no_nested_anchor_chain: hasNestedAnchorChain,
  count_params: hasManyParameters,
  is_empty_block: isEmptySwitchCase,
  no_break_or_return_in_body: lacksLoopExit,
  no_break_or_return: lacksLoopExit,
  same_param_name: reusesParameterName,
  no_terminating_statement: fallsThroughCase,
  has_mixed_async: mixesAwaitWithPromiseChains,
  no_super_call: lacksSuperConstructorCall,
  name_matches_param: nameMatchesParam,
  unsafe_regex_dynamic_identifier: failOpen(interpolatesUnescapedIdentifier),
  incomplete_assertion: isIncompleteAssertion,
  ts_detached_async_call: isDetachedAsyncCall,
};
