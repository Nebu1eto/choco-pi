import {
  childrenOfType,
  firstChildOfType,
  withTreeSitterRoot,
  type TsNode,
  walk,
} from "../../tree-sitter-shared.ts";
import type { FactStore, FileFactId, FileFacts } from "../fact-store.ts";
import type { DispatchContext } from "../types.ts";

export { childrenOfType, firstChildOfType, type TsNode, walk };

export const withFactTree = withTreeSitterRoot;

export async function extractFactsFromTree<K extends FileFactId>(
  ctx: DispatchContext,
  store: FactStore,
  factId: K,
  fallback: FileFacts[K],
  extract: (root: TsNode, content: string) => FileFacts[K],
  coverageFact?: "file.functionFactsCoverage" | "file.importFactsCoverage",
): Promise<void> {
  const writeAll = (value: FileFacts[K], complete: boolean): void => {
    store.setFileFact(ctx.filePath, factId, value);
    if (coverageFact) {
      store.setFileFact(ctx.filePath, coverageFact, complete ? "complete" : "unavailable");
    }
  };
  const content = store.getFileFact(ctx.filePath, "file.content");
  if (content == null) {
    writeAll(fallback, false);
    return;
  }
  const parsed = await withFactTree(ctx.filePath, content, (root) => extract(root, content));
  writeAll(parsed.parsed ? parsed.value : fallback, parsed.parsed);
}
