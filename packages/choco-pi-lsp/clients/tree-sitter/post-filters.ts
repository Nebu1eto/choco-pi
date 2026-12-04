import type { LspBoundaryValue } from "../runtime-guards.ts";
import { logTreeSitterDiagnostic } from "../tree-sitter-logger.ts";
import type { TreeSitterClientInternals } from "./internals.ts";
import type { PostFilter, PostFilterTable } from "./post-filter-context.ts";
import { C_POST_FILTERS } from "./post-filters-c.ts";
import { GENERIC_POST_FILTERS } from "./post-filters-generic.ts";
import { JAVA_POST_FILTERS } from "./post-filters-java.ts";
import { JAVASCRIPT_POST_FILTERS } from "./post-filters-javascript.ts";
import { PYTHON_POST_FILTERS } from "./post-filters-python.ts";
import { SECURITY_POST_FILTERS } from "./post-filters-security.ts";
import type { TreeSitterNode } from "./shared.ts";

const POST_FILTER_TABLES: readonly PostFilterTable[] = [
  GENERIC_POST_FILTERS,
  JAVASCRIPT_POST_FILTERS,
  JAVA_POST_FILTERS,
  PYTHON_POST_FILTERS,
  C_POST_FILTERS,
  SECURITY_POST_FILTERS,
];

const POST_FILTERS: ReadonlyMap<string, PostFilter> = new Map(
  POST_FILTER_TABLES.flatMap((table) => Object.entries(table)),
);

export function applyPostFilter(
  core: TreeSitterClientInternals,
  postFilter: string,
  postFilterParams: LspBoundaryValue,
  captures: Record<string, TreeSitterNode>,
  rootNode?: TreeSitterNode,
): boolean {
  const filter = POST_FILTERS.get(postFilter);
  if (!filter) {
    reportMissingPostFilter(core, postFilter);
    return false;
  }
  return filter({ core, postFilter, params: postFilterParams, captures, rootNode });
}

function reportMissingPostFilter(core: TreeSitterClientInternals, postFilter: string): void {
  if (core.reportedMissingPostFilters.has(postFilter)) return;
  core.reportedMissingPostFilters.add(postFilter);
  logTreeSitterDiagnostic({
    subsystem: "tree-sitter-client",
    message:
      `tree-sitter rule post_filter '${postFilter}' is not implemented — ` +
      `matches for the rules using it are suppressed rather than reported unfiltered. ` +
      `Implement it in applyPostFilter (clients/tree-sitter/post-filters.ts) to re-enable them.`,
    metadata: { postFilter },
  });
}
