import type { LspBoundaryValue } from "../runtime-guards.ts";
import { logTreeSitterDiagnostic } from "../tree-sitter-logger.ts";
import type { TreeSitterClientInternals } from "./internals.ts";
import type { TreeSitterNode } from "./shared.ts";

export type CaptureNodes = Record<string, TreeSitterNode>;

export interface PostFilterContext {
  core: TreeSitterClientInternals;
  postFilter: string;
  params: LspBoundaryValue;
  captures: CaptureNodes;
  rootNode: TreeSitterNode | undefined;
}

export type PostFilter = (context: PostFilterContext) => boolean;

export type PostFilterTable = Readonly<Record<string, PostFilter>>;

export type DescendantSearchResult = "found" | "exhausted" | "truncated";

const DESCENDANT_VISIT_LIMIT = 10_000;

export function searchDescendants(
  root: TreeSitterNode,
  isMatch: (node: TreeSitterNode) => boolean,
): DescendantSearchResult {
  const stack = [root];
  for (let visited = 0; stack.length > 0 && visited < DESCENDANT_VISIT_LIMIT; visited++) {
    const node = stack.pop();
    if (!node) break;
    if (isMatch(node)) return "found";
    stack.push(...(node.children ?? []));
  }
  return stack.length > 0 ? "truncated" : "exhausted";
}

export function hasAncestorOfType(node: TreeSitterNode, type: string): boolean {
  let ancestor = node.parent;
  while (ancestor) {
    if (ancestor.type === type) return true;
    ancestor = ancestor.parent;
  }
  return false;
}

export function firstCapture(captures: CaptureNodes): TreeSitterNode | undefined {
  return Object.values(captures)[0];
}

export function stripQuotes(text: string): string {
  return text.replace(/^["']|["']$/g, "");
}

export function failOpen(filter: PostFilter): PostFilter {
  return (context) => {
    try {
      return filter(context);
    } catch {
      return true;
    }
  };
}

export function reportPostFilterFailure(
  core: TreeSitterClientInternals,
  postFilter: string,
  reason: string,
): void {
  if (core.reportedPostFilterFailures.has(postFilter)) return;
  core.reportedPostFilterFailures.add(postFilter);
  logTreeSitterDiagnostic({
    subsystem: "tree-sitter-client",
    message:
      `tree-sitter rule post_filter '${postFilter}' failed — ` +
      `keeping the diagnostic (fail-open): ${reason}.`,
    metadata: { postFilter },
  });
}
