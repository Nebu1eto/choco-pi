import { stat } from "node:fs/promises";
import * as path from "node:path";
import {
  isExcludedDirName,
  loadProjectIgnoreMatcher,
  type ProjectIgnoreMatcher,
} from "./file-utils.ts";
import {
  inspectGeneratedOrArtifact,
  isGeneratedArtifactDirectoryName,
} from "./generated-artifacts.ts";
import {
  collectSourceFiles,
  collectSourceFilesAsync,
  collectSourceFilesWithBudgetAsync,
  type SourceCollectionOptions,
  type SourceCollectionResult,
} from "./source-filter.ts";

export interface ProjectPathPolicyOptions {
  rootDir: string;
  isDirectory?: boolean;
  includeGenerated?: boolean;
  includeDeclarationFiles?: boolean;
  inspectGeneratedHeaders?: boolean;
  ignoreMatcher?: ProjectIgnoreMatcher;
}

export interface ProjectSourceFilePolicyOptions extends Omit<
  ProjectPathPolicyOptions,
  "isDirectory"
> {}

export interface ProjectSourceCollectionOptions extends SourceCollectionOptions {}

export async function shouldSkipProjectPath(
  filePath: string,
  options: ProjectPathPolicyOptions,
): Promise<boolean> {
  const isDirectory = options.isDirectory === true;
  const matcher = options.ignoreMatcher ?? (await loadProjectIgnoreMatcher(options.rootDir));
  if (await matcher.checkIgnored(filePath, isDirectory)) return true;

  const name = path.basename(filePath);
  if (isDirectory) {
    if (isExcludedDirName(name)) return true;
    return options.includeGenerated !== true && isGeneratedArtifactDirectoryName(name);
  }

  return (
    options.includeGenerated !== true &&
    (await inspectGeneratedOrArtifact(filePath, {
      readContentHeader: options.inspectGeneratedHeaders !== false,
      includeDeclarations: options.includeDeclarationFiles !== true,
    }))
  );
}

export async function shouldScanProjectSourceFile(
  filePath: string,
  options: ProjectSourceFilePolicyOptions,
): Promise<boolean> {
  try {
    if (!(await stat(filePath)).isFile()) return false;
  } catch {
    return false;
  }
  return !(await shouldSkipProjectPath(filePath, {
    ...options,
    isDirectory: false,
  }));
}

export function collectProjectSourceFiles(
  rootDir: string,
  options?: ProjectSourceCollectionOptions,
): Promise<string[]> {
  return collectSourceFiles(rootDir, options);
}

export function collectProjectSourceFilesAsync(
  rootDir: string,
  options?: ProjectSourceCollectionOptions & { budgetMs?: number },
): Promise<string[]> {
  return collectSourceFilesAsync(rootDir, options);
}

export function collectProjectSourceFilesWithBudgetAsync(
  rootDir: string,
  options?: ProjectSourceCollectionOptions & { budgetMs?: number },
): Promise<SourceCollectionResult> {
  return collectSourceFilesWithBudgetAsync(rootDir, options);
}
