import { nodeExecutable } from "@choco-pi/shared/node-runtime";
import { isProjectExecutionAllowed, projectTrustDenialReason } from "../project-trust.ts";
import { safeSpawnAsync } from "../safe-spawn.ts";
import type { AnalyzeFileOptions, McpAnalyzeResult } from "./analyze.ts";
import { isMcpAnalyzeResult } from "./analyze-result-schema.ts";
import type { LspBoundaryValue } from "../runtime-guards.ts";

export interface FreshAnalyzeOutcome {
  result?: McpAnalyzeResult;
  error?: string;
}

export async function analyzeFileFresh(
  workerPath: string,
  file: string,
  cwd: string,
  options: AnalyzeFileOptions = {},
  timeoutMs = 120_000,
): Promise<FreshAnalyzeOutcome> {
  if (!isProjectExecutionAllowed()) return { error: projectTrustDenialReason() };

  const args = [workerPath, `--file=${file}`, `--cwd=${cwd}`];
  if (options.flags) args.push(`--flags=${JSON.stringify(options.flags)}`);
  const { status, stdout, stderr, failure, error } = await safeSpawnAsync(nodeExecutable(), args, {
    timeout: timeoutMs,
    ignoreAmbientSignal: true,
    stdin: "ignore",
  });
  if (failure === "timeout") return { error: `fresh analyze timed out after ${timeoutMs}ms` };
  if (failure === "spawn") {
    return { error: `failed to fork worker: ${error?.message ?? "unknown error"}` };
  }
  if (status !== 0) {
    return { error: `worker exited ${status}: ${stderr.trim() || "(no stderr)"}` };
  }
  try {
    const parsed: LspBoundaryValue = JSON.parse(stdout);
    return isMcpAnalyzeResult(parsed)
      ? { result: parsed }
      : { error: `worker produced an unexpected result shape (${stdout.slice(0, 200)})` };
  } catch {
    return { error: `worker produced invalid JSON (${stderr.trim() || stdout.slice(0, 200)})` };
  }
}
