import type { TreeSitterNode } from "./shared.ts";

const NESTED_FUNCTION_TYPES = new Set([
  "function_declaration",
  "function_expression",
  "arrow_function",
  "method_definition",
  "generator_function",
  "generator_function_declaration",
  "class_declaration",
]);

const LOOP_EXIT_SCOPES = new Set([
  "for_statement",
  "for_in_statement",
  "while_statement",
  "do_statement",
  "switch_statement",
]);

const TERMINATING_STATEMENTS = new Set([
  "break_statement",
  "return_statement",
  "throw_statement",
  "continue_statement",
]);

const BLOCK_STATEMENTS = new Set([
  "statement_block",
  "else_clause",
  "catch_clause",
  "finally_clause",
]);

const BINDING_SEARCH_BOUNDARIES = new Set([
  "statement_block",
  "program",
  "function_declaration",
  "function_expression",
  "arrow_function",
  "method_definition",
]);

const ASSIGNMENT_TYPES = new Set(["assignment_expression", "augmented_assignment_expression"]);

const FALLTHROUGH_COMMENT_VISIT_LIMIT = 500;

function isComment(node: TreeSitterNode): boolean {
  return node.type.includes("comment");
}

function significantChildren(node: TreeSitterNode): TreeSitterNode[] {
  return (node.children ?? []).filter((child) => child.isNamed && !isComment(child));
}

export function hasChildToken(node: TreeSitterNode, token: string): boolean {
  return node.children?.some((child) => child.type === token || child.text === token);
}

export function bindingNames(node: TreeSitterNode | undefined): Set<string> {
  const names = new Set<string>();
  if (!node) return names;
  const stack: TreeSitterNode[] = [node];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.type === "identifier") names.add(current.text);
    else if (current.type === "shorthand_property_identifier_pattern") {
      names.add(current.text);
    }
    if (
      current.type === "property_identifier" ||
      current.type === "type_identifier" ||
      current.type === "computed_property_name"
    )
      continue;
    if (current.type === "assignment_pattern" || current.type === "object_assignment_pattern") {
      const left = current.childForFieldName?.("left");
      if (left) stack.push(left);
      continue;
    }
    stack.push(...(current.children ?? []));
  }
  return names;
}

export function containsYieldInFunctionBody(
  node: TreeSitterNode,
  root: TreeSitterNode = node,
): boolean {
  for (const child of node.children ?? []) {
    if (child.type === "yield") return true;
    if (
      child !== root &&
      ["function_definition", "class_definition", "lambda"].includes(child.type)
    ) {
      continue;
    }
    if (containsYieldInFunctionBody(child, root)) return true;
  }
  return false;
}

export function isLikelySqlAlchemyReceiver(text: string): boolean {
  const tail = text.split(".").pop() ?? text;
  return new Set(["session", "db_session", "async_session", "sync_session"]).has(
    tail.toLowerCase(),
  );
}

export function switchCaseBodyStatements(caseNode: TreeSitterNode): TreeSitterNode[] {
  const named = (caseNode.children ?? []).filter(
    (c: TreeSitterNode) => c.isNamed && !c.type.includes("comment"),
  );
  return named.slice(1);
}

function nextNamedSibling(caseNode: TreeSitterNode): TreeSitterNode | undefined {
  const siblings = (caseNode.parent?.children ?? []).filter((sibling) => sibling.isNamed);
  const index = siblings.findIndex((sibling) => sibling.startIndex === caseNode.startIndex);
  return index >= 0 ? siblings[index + 1] : undefined;
}

function commentsWithin(statement: TreeSitterNode): TreeSitterNode[] {
  const comments: TreeSitterNode[] = [];
  const stack: TreeSitterNode[] = [statement];
  for (let visited = 0; stack.length > 0 && visited < FALLTHROUGH_COMMENT_VISIT_LIMIT; visited++) {
    const node = stack.pop();
    if (!node) break;
    if (isComment(node)) comments.push(node);
    if (!NESTED_FUNCTION_TYPES.has(node.type)) stack.push(...(node.children ?? []));
  }
  return comments;
}

export function hasFallthroughMarker(caseNode: TreeSitterNode): boolean {
  const body = switchCaseBodyStatements(caseNode);
  const last = body[body.length - 1];
  const lastEnd = last?.endIndex ?? caseNode.startIndex;
  const comments = (caseNode.children ?? []).filter(
    (child) => isComment(child) && child.startIndex >= lastEnd,
  );
  const next = nextNamedSibling(caseNode);
  if (next && isComment(next)) comments.push(next);
  if (last) comments.push(...commentsWithin(last));
  return comments.some((comment) => /falls?\s?through/i.test(comment.text));
}

function blockTerminates(block: TreeSitterNode, depth: number): boolean {
  const inner = significantChildren(block);
  const last = inner[inner.length - 1];
  if (!last) return false;
  return statementTerminates(last, depth + 1);
}

function tryStatementTerminates(node: TreeSitterNode, depth: number): boolean {
  const children = node.children ?? [];
  const tryBody = children.find((child) => child.type === "statement_block");
  const bodyTerminates = tryBody ? statementTerminates(tryBody, depth + 1) : false;
  const catches = children.filter((child) => child.type === "catch_clause");
  const finallyClause = children.find((child) => child.type === "finally_clause");
  if (bodyTerminates) {
    return catches.every((catchClause) => statementTerminates(catchClause, depth + 1));
  }
  return !!finallyClause && statementTerminates(finallyClause, depth + 1);
}

function ifStatementTerminates(node: TreeSitterNode, depth: number): boolean {
  const named = significantChildren(node);
  const consequence = named[1];
  const alternative = named[2];
  if (!consequence || !alternative) return false;
  return statementTerminates(consequence, depth + 1) && statementTerminates(alternative, depth + 1);
}

export function statementTerminates(node: TreeSitterNode, depth = 0): boolean {
  if (depth > 20) return false;
  if (TERMINATING_STATEMENTS.has(node.type)) return true;
  if (BLOCK_STATEMENTS.has(node.type)) return blockTerminates(node, depth);
  if (node.type === "try_statement") return tryStatementTerminates(node, depth);
  if (node.type === "if_statement") return ifStatementTerminates(node, depth);
  return false;
}

export function nextSiblingIsSwitchLabel(caseNode: TreeSitterNode): boolean {
  const siblings = (caseNode.parent?.children ?? []).filter(
    (c) => c.isNamed && !c.type.includes("comment"),
  );
  const index = siblings.findIndex((c) => c.startIndex === caseNode.startIndex);
  const next = index >= 0 ? siblings[index + 1] : undefined;
  return next?.type === "switch_case" || next?.type === "switch_default";
}

export function bodyHasLoopExit(node: TreeSitterNode, insideNestedLoop: boolean): boolean {
  for (const child of node.children ?? []) {
    const t = child.type;
    if (NESTED_FUNCTION_TYPES.has(t)) continue;
    if (t === "return_statement" || t === "throw_statement") return true;
    if (t === "break_statement") {
      const labeled = (child.children ?? []).some((c) => c.isNamed);
      if (!insideNestedLoop || labeled) return true;
    }
    if (bodyHasLoopExit(child, insideNestedLoop || LOOP_EXIT_SCOPES.has(t))) {
      return true;
    }
  }
  return false;
}

function bindingNameAt(node: TreeSitterNode): string | undefined {
  if (node.type === "variable_declarator") {
    return node.children?.find((child) => child.isNamed)?.text ?? "";
  }
  if (node.type === "assignment_expression") return node.children?.[0]?.text ?? "";
  if (BINDING_SEARCH_BOUNDARIES.has(node.type)) return "";
  return undefined;
}

export function enclosingBindingName(node: TreeSitterNode | undefined): string {
  let cur: TreeSitterNode | null | undefined = node?.parent;
  for (let depth = 0; cur && depth < 12; depth++) {
    const name = bindingNameAt(cur);
    if (name !== undefined) return name;
    cur = cur.parent;
  }
  return "";
}

export function resolvesToFileLiteralConst(name: string, rootNode: TreeSitterNode): boolean {
  const valueNode = resolveFileConstValueNode(name, rootNode);
  if (!valueNode) return false;
  return isFixedUrlLiteralExpr(valueNode);
}

interface ConstBindingScan {
  constDeclarators: TreeSitterNode[];
  hasNonConstBinding: boolean;
  hasReassignment: boolean;
}

function isConstDeclaration(declaration: TreeSitterNode | null): boolean {
  return (
    declaration?.type === "lexical_declaration" &&
    (declaration.children ?? []).some((child) => child.type === "const")
  );
}

function recordDeclarator(declarator: TreeSitterNode, name: string, scan: ConstBindingScan): void {
  const nameNode = declarator.childForFieldName?.("name");
  if (nameNode?.type !== "identifier" || nameNode.text !== name) return;
  if (isConstDeclaration(declarator.parent)) {
    scan.constDeclarators.push(declarator);
  } else {
    scan.hasNonConstBinding = true;
  }
}

function isPropertyWriteOn(left: TreeSitterNode, name: string): boolean {
  if (left.type !== "member_expression" && left.type !== "subscript_expression") return false;
  const object = left.childForFieldName?.("object");
  return object?.type === "identifier" && object.text === name;
}

function assignmentMutates(left: TreeSitterNode | null | undefined, name: string): boolean {
  if (!left) return false;
  if (left.type === "identifier") return left.text === name;
  if (!isPropertyWriteOn(left, name)) return false;
  const searchOnly =
    left.type === "member_expression" && left.childForFieldName?.("property")?.text === "search";
  return !searchOnly;
}

function scanConstBinding(name: string, rootNode: TreeSitterNode): ConstBindingScan {
  const scan: ConstBindingScan = {
    constDeclarators: [],
    hasNonConstBinding: false,
    hasReassignment: false,
  };
  const stack: TreeSitterNode[] = [rootNode];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    if (node.type === "variable_declarator") {
      recordDeclarator(node, name, scan);
    } else if (
      ASSIGNMENT_TYPES.has(node.type) &&
      assignmentMutates(node.childForFieldName?.("left"), name)
    ) {
      scan.hasReassignment = true;
    }
    for (const child of node.children ?? []) stack.push(child);
  }
  return scan;
}

function resolveFileConstValueNode(name: string, rootNode: TreeSitterNode): TreeSitterNode | null {
  const scan = scanConstBinding(name, rootNode);
  if (scan.hasNonConstBinding || scan.hasReassignment || scan.constDeclarators.length !== 1) {
    return null;
  }
  return scan.constDeclarators[0].childForFieldName?.("value") ?? null;
}

function isFixedUrlLiteralExpr(node: TreeSitterNode): boolean {
  if (node.type === "string") return true;
  if (node.type === "template_string") {
    return !(node.children ?? []).some((c) => c.type === "template_substitution");
  }
  return false;
}

function isImportedBinding(name: string, rootNode: TreeSitterNode): boolean {
  return importedAs(name, rootNode) !== null;
}

interface ImportBinding {
  importedName: string | null;
}

function importBindingAt(node: TreeSitterNode, name: string): ImportBinding | undefined {
  if (node.type === "import_specifier") {
    const nameNode = node.childForFieldName?.("name");
    const local = (node.childForFieldName?.("alias") ?? nameNode)?.text;
    return local === name ? { importedName: nameNode?.text ?? null } : undefined;
  }
  if (node.type !== "namespace_import" && node.type !== "import_clause") return undefined;
  const bindsName = (node.children ?? []).some(
    (child) => child.type === "identifier" && child.text === name,
  );
  return bindsName ? { importedName: name } : undefined;
}

function importedAs(name: string, rootNode: TreeSitterNode): string | null {
  const stack: TreeSitterNode[] = [rootNode];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    const binding = importBindingAt(node, name);
    if (binding) return binding.importedName;
    for (const child of node.children ?? []) stack.push(child);
  }
  return null;
}

function isFixedUrlBaseExpr(base: TreeSitterNode, rootNode: TreeSitterNode): boolean {
  if (base.type === "string") return true;
  if (base.type === "identifier") {
    return isFixedBaseIdentifier(base, rootNode);
  }
  if (base.type === "template_string") {
    for (const child of base.children ?? []) {
      if (child.type !== "template_substitution") continue;
      const inner = (child.children ?? []).find((c) => c.isNamed);
      if (inner?.type !== "identifier" || !isFixedBaseIdentifier(inner, rootNode)) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function isFixedBaseIdentifier(ident: TreeSitterNode, rootNode: TreeSitterNode): boolean {
  const name = ident.text;
  if (!isShadowedByEnclosingParam(ident, name) && resolvesToFileLiteralConst(name, rootNode)) {
    return true;
  }
  return isImportedBinding(name, rootNode);
}

function isShadowedByEnclosingParam(node: TreeSitterNode, name: string): boolean {
  const FUNCTION_TYPES = new Set([
    "function_declaration",
    "function_expression",
    "generator_function",
    "generator_function_declaration",
    "arrow_function",
    "method_definition",
  ]);
  let current: TreeSitterNode | null | undefined = node.parent;
  while (current) {
    if (FUNCTION_TYPES.has(current.type)) {
      const bare = current.childForFieldName?.("parameter");
      if (bare?.type === "identifier" && bare.text === name) return true;
      const params = current.childForFieldName?.("parameters");
      if (params && paramsBindName(params, name)) return true;
    }
    current = current.parent;
  }
  return false;
}

function paramsBindName(params: TreeSitterNode, name: string): boolean {
  for (const param of params.children ?? []) {
    if (!param.isNamed) continue;
    const pattern =
      param.type === "required_parameter" || param.type === "optional_parameter"
        ? param.childForFieldName?.("pattern")
        : param;
    if (pattern && patternBindsName(pattern, name)) return true;
  }
  return false;
}

function patternBindsName(pattern: TreeSitterNode, name: string): boolean {
  if (pattern.type === "identifier") return pattern.text === name;
  const stack: TreeSitterNode[] = [pattern];
  while (stack.length > 0) {
    const n = stack.pop();
    if (!n) continue;
    if (
      (n.type === "identifier" || n.type === "shorthand_property_identifier_pattern") &&
      n.text === name
    ) {
      return true;
    }
    if (n.type === "assignment_pattern") {
      const left = n.childForFieldName?.("left") ?? n.children?.[0];
      if (left) stack.push(left);
      continue;
    }
    for (const c of n.children ?? []) stack.push(c);
  }
  return false;
}

function isUrlConstructor(
  ctor: TreeSitterNode | null | undefined,
  rootNode: TreeSitterNode,
): boolean {
  const ctorName = ctor?.text ?? "";
  if (ctorName === "URL") return true;
  return ctor?.type === "identifier" && importedAs(ctorName, rootNode) === "URL";
}

function newExpressionArguments(expression: TreeSitterNode): TreeSitterNode[] {
  return (expression.childForFieldName?.("arguments")?.children ?? []).filter(
    (child) => child.isNamed && child.type !== "comment",
  );
}

export function resolvesToFixedNewUrlConst(name: string, rootNode: TreeSitterNode): boolean {
  const value = resolveFileConstValueNode(name, rootNode);
  if (value?.type !== "new_expression") return false;
  if (!isUrlConstructor(value.childForFieldName?.("constructor"), rootNode)) return false;
  const args = newExpressionArguments(value);
  if (args.length === 0) return false;
  if (!isFixedUrlLiteralExpr(args[0])) return false;
  if (args.length === 1) return true;
  return isFixedUrlBaseExpr(args[1], rootNode);
}

export function newUrlBaseVarName(urlNode: TreeSitterNode): string | null {
  let member: TreeSitterNode | null | undefined;
  if (urlNode.type === "call_expression") {
    member = urlNode.childForFieldName?.("function");
  } else if (urlNode.type === "member_expression") {
    member = urlNode;
  }
  if (member?.type !== "member_expression") return null;
  const prop = member.childForFieldName?.("property")?.text;
  if (prop !== "toString" && prop !== "href") return null;
  const object = member.childForFieldName?.("object");
  if (object?.type !== "identifier") return null;
  return object.text;
}

export function isSafeSqlAlchemyExpressionCall(node: TreeSitterNode): boolean {
  if (node.type !== "call") return false;
  const callee = node.children?.[0]?.text ?? "";
  const expression = node.text;
  return ["select", "insert", "update", "delete"].some(
    (name) => callee === name || expression.startsWith(`${name}(`),
  );
}
