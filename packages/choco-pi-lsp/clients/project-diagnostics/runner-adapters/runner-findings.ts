import { includePropertiesWhen } from "../../optional-properties.ts";
import type { TestFailure, TestResult } from "../../test-runner-client.ts";
import type { ProjectDiagnostic } from "../types.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathExists } from "../../path-exists.ts";
import { FS_FAN_OUT_LIMIT, mapBounded } from "../../bounded-map.ts";
import type { RuntimeCoordinator } from "../../runtime-coordinator.ts";
import {
  advisoryPathKey,
  validateAdvisoryProvenance,
  type AdvisoryProvenance,
} from "../../advisory-provenance.ts";

export interface TestRunnerFindingsCache {
  content: string;
  stale?: boolean;
  results?: TestResult[];
  testRunGeneration?: number;
  launchedFrom?: AdvisoryProvenance;
  publishedAgainst?: AdvisoryProvenance;
  provenance?: AdvisoryProvenance;
  superseded?: boolean;
}

function failureMessage(failure: TestFailure): string {
  const firstLine = failure.message.split("\n")[0]?.slice(0, 300) ?? "";
  return firstLine ? `${failure.name}: ${firstLine}` : failure.name;
}

const LOCATION_LINE_COL_RE = /:(\d+)(?::(\d+))?$/;

function parseLocation(location: string | undefined) {
  if (!location) return {};
  const match = LOCATION_LINE_COL_RE.exec(location);
  if (!match) return {};
  return {
    line: Number.parseInt(match[1], 10),
    ...includePropertiesWhen(match[2], () => ({ column: Number.parseInt(match[2], 10) })),
  };
}

export function testResultToProjectDiagnostics(
  result: TestResult,
  stale = false,
): ProjectDiagnostic[] {
  if (result.failed === 0 && !result.error) return [];
  const stalePrefix = stale ? "[stale — from a prior turn] " : "";

  if (result.failures.length > 0) {
    return result.failures.map((failure) => ({
      filePath: result.file,
      ...parseLocation(failure.location),
      severity: "error",
      semantic: "blocking",
      tool: "test-runner",
      runner: result.runner,
      rule: `test:${result.runner}`,
      message: `${stalePrefix}${failureMessage(failure)}`,
      source: "project-scan",
    }));
  }

  return [
    {
      filePath: result.file,
      severity: "error",
      semantic: "blocking",
      tool: "test-runner",
      runner: result.runner,
      rule: `test:${result.runner}`,
      message: `${stalePrefix}${
        result.error ? `Test run error: ${result.error}` : `${result.failed} test(s) failed`
      }`,
      source: "project-scan",
    },
  ];
}

interface FindingsProjection {
  readonly results: readonly TestResult[];
  readonly root: string;
  readonly historical: boolean;
  readonly provenancePaths: readonly string[];
}

function findingsProjection(
  cache: TestRunnerFindingsCache,
  cwd: string | undefined,
  runtime: RuntimeCoordinator | undefined,
): FindingsProjection | undefined {
  if (!cache.results || cache.results.length === 0) return undefined;
  const validation = cwd
    ? validateAdvisoryProvenance(cache, cwd, runtime)
    : { status: "unknown" as const, reasons: ["validation-context-missing"] };
  return {
    results: cache.results,
    root: cwd ?? process.cwd(),
    historical:
      cache.superseded === true || cache.stale === true || validation.status !== "current",
    provenancePaths: (cache.provenance?.files ?? []).map((file) => file.path),
  };
}

function projectFindings(
  projection: FindingsProjection,
  provenancePresent: readonly boolean[],
): ProjectDiagnostic[] {
  const { results, root, historical, provenancePaths } = projection;
  const missingKeys = new Set(
    provenancePaths
      .filter((_, index) => !provenancePresent[index])
      .map((filePath) => advisoryPathKey(filePath, root)),
  );
  return results
    .filter((result) => !missingKeys.has(advisoryPathKey(result.file, root)))
    .flatMap((result) => testResultToProjectDiagnostics(result, historical))
    .map((diagnostic) =>
      historical
        ? {
            ...diagnostic,
            severity: "info" as const,
            semantic: "none" as const,
            message: diagnostic.message.startsWith("[stale")
              ? diagnostic.message
              : `[historical — re-run to confirm] ${diagnostic.message}`,
          }
        : diagnostic,
    );
}

export function testRunnerFindingsToProjectDiagnostics(
  cache: TestRunnerFindingsCache,
  cwd?: string,
  runtime?: RuntimeCoordinator,
): ProjectDiagnostic[] {
  const projection = findingsProjection(cache, cwd, runtime);
  if (!projection) return [];
  const provenancePresent = projection.provenancePaths.map((filePath) =>
    fs.existsSync(path.resolve(projection.root, filePath)),
  );
  return projectFindings(projection, provenancePresent);
}

export async function testRunnerFindingsToProjectDiagnosticsAsync(
  cache: TestRunnerFindingsCache,
  cwd?: string,
  runtime?: RuntimeCoordinator,
): Promise<ProjectDiagnostic[]> {
  const projection = findingsProjection(cache, cwd, runtime);
  if (!projection) return [];
  const provenancePresent = await mapBounded(
    projection.provenancePaths,
    FS_FAN_OUT_LIMIT,
    (filePath) => pathExists(path.resolve(projection.root, filePath)),
  );
  return projectFindings(projection, provenancePresent);
}
