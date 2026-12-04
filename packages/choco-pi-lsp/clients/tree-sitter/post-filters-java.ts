import {
  failOpen,
  searchDescendants,
  type PostFilterContext,
  type PostFilterTable,
} from "./post-filter-context.ts";
import type { TreeSitterNode } from "./shared.ts";

const ASSERTION_METHOD_NAME = /^(?:assert\w*|fail|verify|expect|check|assume\w*)$/i;

const BASE_CASE_NODE_TYPES = new Set([
  "if_statement",
  "switch_expression",
  "switch_statement",
  "while_statement",
  "do_statement",
  "for_statement",
  "enhanced_for_statement",
  "ternary_expression",
]);

const SWITCH_GROUP_TERMINATORS = new Set([
  "break_statement",
  "return_statement",
  "throw_statement",
  "continue_statement",
  "yield_statement",
]);

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isMethodInvocation(node: TreeSitterNode, object: string, name: string): boolean {
  return (
    node.type === "method_invocation" &&
    node.childForFieldName?.("object")?.text === object &&
    node.childForFieldName?.("name")?.text === name
  );
}

function isAssertionInvocation(node: TreeSitterNode): boolean {
  if (node.type !== "method_invocation") return false;
  const name = node.childForFieldName?.("name")?.text ?? "";
  return ASSERTION_METHOD_NAME.test(name);
}

function differsOnlyByCase({ captures }: PostFilterContext): boolean {
  const field = captures.FIELD?.text ?? "";
  const method = captures.METHOD?.text ?? "";
  return field !== method && field.toLocaleLowerCase() === method.toLocaleLowerCase();
}

function isInDefaultPackage({ rootNode }: PostFilterContext): boolean {
  if (!rootNode) return true;
  return !(rootNode.children ?? []).some((node) => node.type === "package_declaration");
}

function lacksSuperCall({ captures }: PostFilterContext): boolean {
  const body = captures.BODY;
  const method = captures.METHOD?.text ?? "";
  if (!body || !method) return true;
  return searchDescendants(body, (node) => isMethodInvocation(node, "super", method)) !== "found";
}

function lacksAssertionCall({ captures }: PostFilterContext): boolean {
  const body = captures.BODY;
  if (!body) return true;
  return searchDescendants(body, isAssertionInvocation) !== "found";
}

function leavesResourceOpen({ core, captures, rootNode }: PostFilterContext): boolean {
  const declaration = captures.DECL;
  const resource = captures.RESOURCE?.text ?? "";
  if (!declaration || !resource) return true;
  const scope =
    core.navigator.findParent(declaration, [
      "method_declaration",
      "constructor_declaration",
      "block",
    ]) ?? rootNode;
  if (!scope) return true;
  const resourceWord = new RegExp(`\\b${escapeRegExp(resource)}\\b`);
  const releasesResource = (node: TreeSitterNode): boolean =>
    isMethodInvocation(node, resource, "close") ||
    (node.type === "resource" && resourceWord.test(node.text ?? ""));
  return searchDescendants(scope, releasesResource) !== "found";
}

function recursesWithoutBaseCase({ core, captures }: PostFilterContext): boolean {
  const method = captures.NAME?.text ?? "";
  if (!method || captures.RECURSE?.text !== method) return false;
  const call = captures.CALL;
  const declaration = call ? core.navigator.findParent(call, ["method_declaration"]) : undefined;
  if (!declaration) return true;
  const search = searchDescendants(declaration, (node) => BASE_CASE_NODE_TYPES.has(node.type));
  return search === "exhausted";
}

function isDoubleCheckedLocking({ captures }: PostFilterContext): boolean {
  const outer = captures.FIELD?.text;
  const inner = captures.FIELD2?.text;
  return !!outer && outer === inner;
}

function rootOf(node: TreeSitterNode): TreeSitterNode {
  let root = node;
  while (root.parent) root = root.parent;
  return root;
}

function isClassNamed(node: TreeSitterNode, name: string): boolean {
  return node.type === "class_declaration" && node.childForFieldName?.("name")?.text === name;
}

function declaresField(classNode: TreeSitterNode, fieldName: string): boolean {
  const body = classNode.childForFieldName?.("body");
  for (const member of body?.children ?? []) {
    if (member.type !== "field_declaration") continue;
    const declaresName = (member.children ?? []).some(
      (declarator) =>
        declarator.type === "variable_declarator" &&
        declarator.childForFieldName?.("name")?.text === fieldName,
    );
    if (declaresName) return true;
  }
  return false;
}

function shadowsParentField({ captures }: PostFilterContext): boolean {
  const parentName = captures.PARENT?.text;
  const fieldName = captures.NAME?.text;
  if (!parentName || !fieldName) return false;
  const stack: TreeSitterNode[] = [rootOf(captures.NAME)];
  while (stack.length) {
    const node = stack.pop();
    if (!node) break;
    if (isClassNamed(node, parentName) && declaresField(node, fieldName)) return true;
    for (const child of node.children ?? []) stack.push(child);
  }
  return false;
}

function lacksBreakBetweenCases({ captures }: PostFilterContext): boolean {
  const group = captures.LABEL?.parent;
  if (!group) return false;
  return !(group.children ?? []).some((child) => SWITCH_GROUP_TERMINATORS.has(child.type));
}

export const JAVA_POST_FILTERS: PostFilterTable = {
  differs_only_by_case: failOpen(differsOnlyByCase),
  in_default_package: failOpen(isInDefaultPackage),
  missing_super_call: failOpen(lacksSuperCall),
  no_assertion_call: failOpen(lacksAssertionCall),
  not_closed_or_try_with_resources: failOpen(leavesResourceOpen),
  same_method_no_base_case: failOpen(recursesWithoutBaseCase),
  is_double_checked_locking: isDoubleCheckedLocking,
  shadows_parent_field: shadowsParentField,
  missing_break_between_cases: lacksBreakBetweenCases,
};
