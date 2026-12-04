import type { LspBoundaryValue } from "../runtime-guards.ts";
import {
  firstCapture,
  type PostFilterContext,
  type PostFilterTable,
} from "./post-filter-context.ts";
import type { TreeSitterNode } from "./shared.ts";

const COMMENT_NODE_TYPES = new Set(["comment", "line_comment", "block_comment"]);

const RUBY_EMPTY_RESCUE_NODE_TYPES = ["comment", "nil", "nil_literal"];

const GO_SIGNATURE_RETURN_PART = /func\s*(?:\([^)]*\)\s*)?[A-Za-z_]\w*\s*\([^)]*\)\s*(.*)$/s;

function hasEmptyBody({ captures }: PostFilterContext): boolean {
  const bodyNode = captures.BODY;
  if (!bodyNode) return true;
  return !bodyNode.children.some(
    (child: TreeSitterNode) => child.isNamed && !COMMENT_NODE_TYPES.has(child.type),
  );
}

function hasCalcOperatorWithoutSpaces({ captures }: PostFilterContext): boolean {
  const text = captures.EXPR?.text ?? "";
  return /[\w%)][+-][\w.(]/.test(text);
}

function isInTestBlock({ core, captures }: PostFilterContext): boolean {
  const first = firstCapture(captures);
  return !!first && core.navigator.isInTestBlock(first);
}

function isOutsideTestBlock({ core, captures }: PostFilterContext): boolean {
  const first = firstCapture(captures);
  return !first || !core.navigator.isInTestBlock(first);
}

function isOutsideTryCatch({ core, captures }: PostFilterContext): boolean {
  const first = firstCapture(captures);
  return !first || !core.navigator.isInTryCatch(first);
}

function isInTryCatch({ core, captures }: PostFilterContext): boolean {
  const first = firstCapture(captures);
  return !!first && core.navigator.isInTryCatch(first);
}

function isOutsideFunction({ core, captures }: PostFilterContext): boolean {
  const first = firstCapture(captures);
  return (
    !first ||
    !core.navigator.isInside(first, [
      "function_definition",
      "function_declaration",
      "method_definition",
      "arrow_function",
    ])
  );
}

function returnsError({ core, captures }: PostFilterContext): boolean {
  const first = firstCapture(captures);
  if (!first) return false;
  const funcNode = core.navigator.findParent(first, ["function_declaration", "method_declaration"]);
  if (!funcNode) return false;
  const signature = funcNode.text.split("{", 1)[0]?.trim() ?? "";
  const returnPart = GO_SIGNATURE_RETURN_PART.exec(signature)?.[1]?.trim() ?? "";
  return returnPart.length > 0 && /\berror\b/.test(returnPart);
}

function hasEmptyRescueBody({ captures }: PostFilterContext): boolean {
  const bodyNode = captures.BODY;
  if (!bodyNode) return true;
  return !bodyNode.children.some(
    (child: TreeSitterNode) => child.isNamed && !RUBY_EMPTY_RESCUE_NODE_TYPES.includes(child.type),
  );
}

function capturesMatchPatterns({ captures, params }: PostFilterContext): boolean {
  for (const [captureName, pattern] of Object.entries<LspBoundaryValue>(
    Object.assign({}, params),
  )) {
    const node = captures[captureName];
    if (!node) return false;
    if (!new RegExp(String(pattern)).test(node.text)) return false;
  }
  return true;
}

export const GENERIC_POST_FILTERS: PostFilterTable = {
  empty_body: hasEmptyBody,
  calc_missing_spaces: hasCalcOperatorWithoutSpaces,
  in_test_block: isInTestBlock,
  not_in_test_block: isOutsideTestBlock,
  not_in_try_catch: isOutsideTryCatch,
  in_try_catch: isInTryCatch,
  not_in_function: isOutsideFunction,
  returns_error: returnsError,
  ruby_empty_rescue: hasEmptyRescueBody,
  match_captures: capturesMatchPatterns,
};
