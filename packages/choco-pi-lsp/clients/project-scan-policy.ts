import {
  collectSourceFilesWithBudgetAsync,
  type SourceCollectionOptions,
  type SourceCollectionResult,
} from "./source-filter.ts";

export interface ProjectSourceCollectionOptions extends SourceCollectionOptions {}

export function collectProjectSourceFilesWithBudgetAsync(
  rootDir: string,
  options?: ProjectSourceCollectionOptions & { budgetMs?: number },
): Promise<SourceCollectionResult> {
  return collectSourceFilesWithBudgetAsync(rootDir, options);
}
