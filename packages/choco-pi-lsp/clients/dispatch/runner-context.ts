import * as path from "node:path";
import { normalizeFilePathAsync } from "../path-utils.ts";
import { findFirstExistingPath } from "./path-probes.ts";

interface RunnerPathCandidates {
  readonly probes: readonly string[];
  readonly fallback: string;
}

function runnerPathCandidates(cwd: string, filePath: string): RunnerPathCandidates {
  if (path.isAbsolute(filePath)) {
    return { probes: [], fallback: path.resolve(filePath) };
  }

  const probes: string[] = [];
  const normalizedRelative = filePath.replace(/\\/g, "/");
  const cwdBaseName = path.basename(path.resolve(cwd)).replace(/\\/g, "/");
  if (
    cwdBaseName &&
    (normalizedRelative === cwdBaseName || normalizedRelative.startsWith(`${cwdBaseName}/`))
  ) {
    const trimmedRelative =
      normalizedRelative === cwdBaseName ? "" : normalizedRelative.slice(cwdBaseName.length + 1);
    const trimmedCandidate = trimmedRelative
      ? path.resolve(cwd, trimmedRelative)
      : path.resolve(cwd);
    probes.push(trimmedCandidate);
  }

  const directCandidate = path.resolve(cwd, filePath);
  probes.push(directCandidate);

  let current = path.resolve(cwd);
  const { root } = path.parse(current);
  while (current !== root) {
    const parent = path.dirname(current);
    if (parent === current) break;
    probes.push(path.resolve(parent, filePath));
    current = parent;
  }

  return { probes, fallback: directCandidate };
}

async function resolveAgainstAncestorsAsync(cwd: string, filePath: string): Promise<string> {
  const { probes, fallback } = runnerPathCandidates(cwd, filePath);
  return (await findFirstExistingPath(probes)) ?? fallback;
}

export async function resolveRunnerPathAsync(cwd: string, filePath: string): Promise<string> {
  return normalizeFilePathAsync(await resolveAgainstAncestorsAsync(cwd, filePath));
}

function runnerDisplayPath(cwdKey: string, fileKey: string): string {
  const relative = path.relative(cwdKey, fileKey).replace(/\\/g, "/");
  if (relative && relative !== "." && !relative.startsWith("../")) {
    return relative;
  }
  return fileKey;
}

export async function toRunnerDisplayPathAsync(cwd: string, filePath: string): Promise<string> {
  const [cwdKey, fileKey] = await Promise.all([
    normalizeFilePathAsync(path.resolve(cwd)),
    resolveRunnerPathAsync(cwd, filePath),
  ]);
  return runnerDisplayPath(cwdKey, fileKey);
}
