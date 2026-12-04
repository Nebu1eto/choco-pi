import { stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

import { isOpenNavigationCommand } from "../../command-taxonomy.ts";
import type { CompiledAgentBrowserJob } from "../../input-modes/types.ts";
import { isFileUrl } from "../../managed-session-state-policy.ts";
import {
  extractUpstreamCommandTokens,
  parseWaitCommandTokens,
  redactInvocationArgs,
  redactSensitiveText,
} from "../../runtime.ts";
import { parseValidBatchStepEntries } from "../batch-stdin.ts";
import { getScreenshotPathTokenIndex } from "./artifact-paths.ts";
import { sleepMs } from "./diagnostics.ts";
import { extractStringResultField, runSessionCommandData } from "./session-state.ts";
import type {
  TimeoutArtifactEvidence,
  TimeoutPartialProgress,
  TimeoutProgressStep,
} from "./types.ts";

interface TimeoutProgressStepsResult {
  openedButPostOpenTimedOut?: boolean;
  retryStep?: TimeoutProgressStep;
  steps: TimeoutProgressStep[];
}

interface TimeoutProgressOptions {
  command?: string;
  compiledJob?: CompiledAgentBrowserJob;
  cwd: string;
  namespace?: string;
  sessionName?: string;
  stdin?: string;
}

interface RecoveredTimeoutPage {
  recoveredUrl?: string;
  title?: string;
}

type TimeoutCurrentPage = NonNullable<TimeoutPartialProgress["currentPage"]>;

const MAX_SHOWN_TIMEOUT_STEPS = 6;
const SENSITIVE_DIAGNOSTIC_TEXT_PATTERN =
  /(?:secret|token|password|passwd|credential|auth|api[-_]?key|bearer)/i;
const PATH_SEPARATOR_RUN_PATTERN = /^[/\\]+$/;

function getTimeoutProgressSteps(
  compiledJob: CompiledAgentBrowserJob | undefined,
  command: string | undefined,
  stdin: string | undefined,
): Array<{ args: string[]; generatedFrom?: string; index: number }> {
  if (compiledJob)
    return compiledJob.steps.map((step, index) => ({
      args: step.args,
      generatedFrom: step.generatedFrom,
      index: index + 1,
    }));
  if (command !== "batch" || !stdin) return [];
  return parseValidBatchStepEntries(stdin).map(({ index, step }) => ({
    args: step,
    index: index + 1,
  }));
}

function getLastPositionalToken(args: string[], startIndex = 1): string | undefined {
  for (let index = args.length - 1; index >= startIndex; index -= 1) {
    const token = args[index];
    if (token && !token.startsWith("-")) return token;
  }
  return undefined;
}

function getTimeoutStepArtifactPath(args: string[]): string | undefined {
  const commandArgs = extractUpstreamCommandTokens(args);
  const [command] = commandArgs;
  if (command === "screenshot") {
    const index = getScreenshotPathTokenIndex(commandArgs);
    return index === undefined ? undefined : commandArgs[index];
  }
  if (command === "pdf") return getLastPositionalToken(commandArgs);
  if (command === "download") return getLastPositionalToken(commandArgs, 2);
  if (command === "wait") return parseWaitCommandTokens(commandArgs).downloadPath;
  return undefined;
}

async function statTimeoutArtifactPath(
  absolutePath: string,
): Promise<{ exists: false } | { exists: true; sizeBytes: number }> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const stats = await stat(absolutePath);
      return { exists: true, sizeBytes: stats.size };
    } catch {
      if (attempt < 2) await sleepMs(25);
    }
  }
  return { exists: false };
}

async function collectTimeoutArtifactEvidence(
  cwd: string,
  steps: Array<{ args: string[]; index: number }>,
): Promise<TimeoutArtifactEvidence[]> {
  const evidence: TimeoutArtifactEvidence[] = [];
  for (const step of steps) {
    const path = getTimeoutStepArtifactPath(step.args);
    if (!path) continue;
    const absolutePath = isAbsolute(path) ? path : resolve(cwd, path);
    const artifact = await statTimeoutArtifactPath(absolutePath);
    evidence.push(
      artifact.exists
        ? {
            absolutePath,
            exists: true,
            path,
            sizeBytes: artifact.sizeBytes,
            state: "verified",
            stepIndex: step.index,
          }
        : { absolutePath, exists: false, path, state: "missing", stepIndex: step.index },
    );
  }
  return evidence;
}

function getPlannedCurrentPageUrl(
  steps: Array<{ args: string[]; index: number }>,
): string | undefined {
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const args = steps[index]?.args ?? [];
    if (isOpenNavigationCommand(args[0]) || args[0] === "pushstate")
      return getLastPositionalToken(args);
  }
  return undefined;
}

const TIMEOUT_RETRYABLE_COMMANDS = new Set([
  "console",
  "diff",
  "errors",
  "get",
  "goto",
  "navigate",
  "network",
  "open",
  "pdf",
  "pushstate",
  "screenshot",
  "snapshot",
  "tab",
  "vitals",
  "wait",
]);

function getTimeoutStepRetry(step: { args: string[] }): { args: string[] } | undefined {
  const command = step.args[0];
  return command && TIMEOUT_RETRYABLE_COMMANDS.has(command) ? { args: step.args } : undefined;
}

function normalizeUrlForTimeoutComparison(url: string | undefined): URL | undefined {
  if (!url) return undefined;
  try {
    return new URL(url);
  } catch {
    return undefined;
  }
}

function currentUrlMatchesNavigationStep(
  currentUrl: string | undefined,
  plannedUrl: string | undefined,
): boolean {
  if (!currentUrl || !plannedUrl) return false;
  if (currentUrl === plannedUrl) return true;
  const current = normalizeUrlForTimeoutComparison(currentUrl);
  const planned = normalizeUrlForTimeoutComparison(plannedUrl);
  if (!current || !planned || current.origin !== planned.origin) return false;
  const plannedPath = planned.pathname.endsWith("/") ? planned.pathname : `${planned.pathname}/`;
  const currentPath = current.pathname.endsWith("/") ? current.pathname : `${current.pathname}/`;
  return planned.pathname === "/" || currentPath.startsWith(plannedPath);
}

function isNavigationStepArgs(args: string[]): boolean {
  return isOpenNavigationCommand(args[0]) || args[0] === "pushstate";
}

function classifyTimeoutStepEvidence(
  step: { args: string[]; generatedFrom?: string; index: number },
  options: {
    artifacts: TimeoutArtifactEvidence[];
    currentPageSource?: "live" | "planned";
    currentPageUrl?: string;
  },
): TimeoutProgressStep {
  const stepArtifacts = options.artifacts.filter((artifact) => artifact.stepIndex === step.index);
  if (stepArtifacts.some((artifact) => artifact.exists))
    return {
      ...step,
      reason: "Declared artifact exists on disk after timeout.",
      status: "completed",
    };
  const navigationUrl = isNavigationStepArgs(step.args)
    ? getLastPositionalToken(step.args)
    : undefined;
  if (
    options.currentPageSource === "live" &&
    currentUrlMatchesNavigationStep(options.currentPageUrl, navigationUrl)
  )
    return { ...step, reason: "Live page URL was recovered after timeout.", status: "completed" };
  return {
    ...step,
    reason:
      stepArtifacts.length > 0
        ? "Declared artifact was not present when the watchdog fired."
        : undefined,
    status: "unknown",
  };
}

function completeStepsBeforeLatestCompletion(steps: TimeoutProgressStep[]): TimeoutProgressStep[] {
  const highestCompletedIndex = Math.max(
    0,
    ...steps.filter((step) => step.status === "completed").map((step) => step.index),
  );
  return steps.map((step) =>
    step.status === "unknown" && step.index < highestCompletedIndex
      ? {
          ...step,
          reason:
            "Later step completion evidence indicates the batch advanced past this step before timeout.",
          status: "completed",
        }
      : step,
  );
}

function findLastCompletedNavigationIndex(steps: TimeoutProgressStep[]): number | undefined {
  const indexes = steps
    .filter((step) => step.status === "completed" && isNavigationStepArgs(step.args))
    .map((step) => step.index);
  return indexes.length > 0 ? Math.max(...indexes) : undefined;
}

function buildTimedOutRetryStep(step: TimeoutProgressStep): TimeoutProgressStep {
  const retry = getTimeoutStepRetry(step);
  const fallbackReason = retry
    ? "Likely active when the wrapper watchdog fired."
    : "Likely active when the wrapper watchdog fired; executable retry omitted because this step may have already mutated page state.";
  return { ...step, reason: step.reason ?? fallbackReason, retry, status: "failed" };
}

function markIncompleteTimeoutSteps(steps: TimeoutProgressStep[]): TimeoutProgressStepsResult {
  let retryStep: TimeoutProgressStep | undefined;
  const markedSteps: TimeoutProgressStep[] = [];
  for (const step of steps) {
    if (step.status === "completed") {
      markedSteps.push(step);
      continue;
    }
    if (retryStep) {
      markedSteps.push({
        ...step,
        reason: step.reason ?? `Pending behind timed-out step ${retryStep.index}.`,
        status: "pending",
      });
      continue;
    }
    retryStep = buildTimedOutRetryStep(step);
    markedSteps.push({ ...retryStep });
  }
  return { retryStep, steps: markedSteps };
}

function buildTimeoutProgressSteps(options: {
  artifacts: TimeoutArtifactEvidence[];
  currentPageSource?: "live" | "planned";
  currentPageUrl?: string;
  steps: Array<{ args: string[]; generatedFrom?: string; index: number }>;
}): TimeoutProgressStepsResult {
  const evidenceSteps = options.steps.map((step) => classifyTimeoutStepEvidence(step, options));
  const completedSteps = completeStepsBeforeLatestCompletion(evidenceSteps);
  const lastCompletedNavigationIndex = findLastCompletedNavigationIndex(completedSteps);
  const { retryStep, steps } = markIncompleteTimeoutSteps(completedSteps);
  return {
    openedButPostOpenTimedOut:
      lastCompletedNavigationIndex !== undefined &&
      retryStep !== undefined &&
      retryStep.index > lastCompletedNavigationIndex,
    retryStep,
    steps,
  };
}

async function recoverTimeoutPage(options: TimeoutProgressOptions): Promise<RecoveredTimeoutPage> {
  const sessionTarget = {
    cwd: options.cwd,
    namespace: options.namespace,
    sessionName: options.sessionName,
  };
  const urlData = await runSessionCommandData({ ...sessionTarget, args: ["get", "url"] });
  const recoveredUrl =
    extractStringResultField(urlData, "result") ?? extractStringResultField(urlData, "url");
  if (!recoveredUrl || isFileUrl(recoveredUrl)) return { recoveredUrl, title: undefined };
  const titleData = await runSessionCommandData({ ...sessionTarget, args: ["get", "title"] });
  const title =
    extractStringResultField(titleData, "result") ?? extractStringResultField(titleData, "title");
  return { recoveredUrl, title };
}

function getTimeoutCurrentPageSource(
  recoveredUrl: string | undefined,
  plannedUrl: string | undefined,
  title: string | undefined,
): TimeoutCurrentPage["source"] {
  if (recoveredUrl) return "live";
  if (plannedUrl) return "planned";
  return title ? "live" : undefined;
}

function describeTimeoutPageState(
  page: RecoveredTimeoutPage,
  plannedUrl: string | undefined,
): string {
  if (page.recoveredUrl || page.title) return " and current page state";
  return plannedUrl ? " and planned page URL" : "";
}

function pluralSuffix(count: number): string {
  return count === 1 ? "" : "s";
}

function summarizeTimeoutPartialProgress(
  stepProgress: TimeoutProgressStepsResult,
  artifacts: TimeoutArtifactEvidence[],
  pageStateSummary: string,
): string {
  const plannedStepCount = stepProgress.steps.length;
  const completedSteps = stepProgress.steps.filter((step) => step.status === "completed").length;
  const foundArtifacts = artifacts.filter((artifact) => artifact.exists).length;
  const retrySummary = stepProgress.retryStep
    ? ` Retry step ${stepProgress.retryStep.index} is the first incomplete step.`
    : "";
  return `Timed out before upstream returned final results; recovered ${completedSteps}/${plannedStepCount} planned step state${pluralSuffix(plannedStepCount)} and ${foundArtifacts}/${artifacts.length} declared artifact path${pluralSuffix(artifacts.length)}${pageStateSummary}.${retrySummary}`;
}

export async function collectTimeoutPartialProgress(
  options: TimeoutProgressOptions,
): Promise<TimeoutPartialProgress | undefined> {
  const rawSteps = getTimeoutProgressSteps(options.compiledJob, options.command, options.stdin);
  const artifacts = await collectTimeoutArtifactEvidence(options.cwd, rawSteps);
  const page = await recoverTimeoutPage(options);
  const { recoveredUrl, title } = page;
  const plannedUrl = recoveredUrl ? undefined : getPlannedCurrentPageUrl(rawSteps);
  const url = recoveredUrl ?? plannedUrl;
  if (rawSteps.length === 0 && artifacts.length === 0 && !url && !title) return undefined;
  const stepProgress = buildTimeoutProgressSteps({
    artifacts,
    currentPageSource: recoveredUrl ? "live" : undefined,
    currentPageUrl: recoveredUrl,
    steps: rawSteps,
  });
  const currentPage =
    url || title
      ? { source: getTimeoutCurrentPageSource(recoveredUrl, plannedUrl, title), title, url }
      : undefined;
  return {
    artifacts,
    currentPage,
    liveUrlRecovered: recoveredUrl !== undefined,
    openedButPostOpenTimedOut: stepProgress.openedButPostOpenTimedOut,
    retryStep: stepProgress.retryStep,
    steps: stepProgress.steps.length > 0 ? stepProgress.steps : undefined,
    summary: summarizeTimeoutPartialProgress(
      stepProgress,
      artifacts,
      describeTimeoutPageState(page, plannedUrl),
    ),
  };
}

function redactDiagnosticPathSegment(segment: string): string {
  if (PATH_SEPARATOR_RUN_PATTERN.test(segment)) return segment;
  return redactSensitiveText(segment) !== segment || SENSITIVE_DIAGNOSTIC_TEXT_PATTERN.test(segment)
    ? "[REDACTED]"
    : segment;
}

function redactSensitivePathSegmentsForDiagnostic(path: string): string {
  return path
    .split(/([/\\]+)/)
    .map(redactDiagnosticPathSegment)
    .join("");
}

function isSensitiveSearchParam(key: string, value: string): boolean {
  return (
    redactSensitiveText(key) !== key ||
    redactSensitiveText(value) !== value ||
    SENSITIVE_DIAGNOSTIC_TEXT_PATTERN.test(`${key} ${value}`)
  );
}

function sanitizeCurrentPageUrlForTimeoutDiagnostic(url: string): string {
  try {
    const parsedUrl = new URL(url);
    parsedUrl.pathname = parsedUrl.pathname
      .split("/")
      .map((segment) => redactSensitivePathSegmentsForDiagnostic(segment))
      .join("/");
    for (const [key, value] of parsedUrl.searchParams.entries())
      if (isSensitiveSearchParam(key, value)) parsedUrl.searchParams.set(key, "[REDACTED]");
    if (parsedUrl.hash)
      parsedUrl.hash = redactSensitivePathSegmentsForDiagnostic(
        redactSensitiveText(parsedUrl.hash),
      );
    return redactSensitiveText(parsedUrl.toString());
  } catch {
    return redactSensitivePathSegmentsForDiagnostic(redactSensitiveText(url));
  }
}

function redactDiagnosticText(text: string): string {
  return redactSensitivePathSegmentsForDiagnostic(redactSensitiveText(text));
}

function formatTimeoutCurrentPageLine(progress: TimeoutPartialProgress): string | undefined {
  const { currentPage } = progress;
  const currentPageTitle = currentPage?.title ? redactDiagnosticText(currentPage.title) : undefined;
  const currentPageUrl = currentPage?.url
    ? sanitizeCurrentPageUrlForTimeoutDiagnostic(currentPage.url)
    : undefined;
  if (!currentPageTitle && !currentPageUrl) return undefined;
  return `Current page: ${[currentPageTitle, currentPageUrl].filter(Boolean).join(" — ")}`;
}

function formatTimeoutStepLine(step: TimeoutProgressStep): string {
  const commandText = redactSensitivePathSegmentsForDiagnostic(
    redactInvocationArgs(step.args).join(" "),
  );
  const generatedFrom = step.generatedFrom ? `, generated from ${step.generatedFrom}` : "";
  const reason = step.reason ? ` — ${redactDiagnosticText(step.reason)}` : "";
  return `- Step ${step.index} [${step.status}${generatedFrom}]: ${commandText}${reason}`;
}

function formatTimeoutStepLines(steps: TimeoutProgressStep[] | undefined): string[] {
  if (!steps || steps.length === 0) return [];
  const shownSteps = steps.slice(0, MAX_SHOWN_TIMEOUT_STEPS);
  const lines = ["Planned steps:", ...shownSteps.map(formatTimeoutStepLine)];
  const omittedCount = steps.length - shownSteps.length;
  if (omittedCount > 0)
    lines.push(`- ... ${omittedCount} more step${pluralSuffix(omittedCount)} omitted`);
  return lines;
}

function describeTimeoutArtifactPresence(artifact: TimeoutArtifactEvidence): string {
  if (!artifact.exists) return "missing";
  return artifact.sizeBytes !== undefined ? `exists, ${artifact.sizeBytes} bytes` : "exists";
}

function formatTimeoutArtifactLine(artifact: TimeoutArtifactEvidence): string {
  return `Artifact from step ${artifact.stepIndex}: ${redactSensitivePathSegmentsForDiagnostic(artifact.path)} (${describeTimeoutArtifactPresence(artifact)})`;
}

export function formatTimeoutPartialProgressText(progress: TimeoutPartialProgress): string {
  const lines = [`Timeout partial progress: ${progress.summary}`];
  const currentPageLine = formatTimeoutCurrentPageLine(progress);
  if (currentPageLine) lines.push(currentPageLine);
  lines.push(...formatTimeoutStepLines(progress.steps));
  const retryArgs = progress.retryStep?.retry?.args;
  if (retryArgs)
    lines.push(`Retry failed step: ${JSON.stringify({ args: redactInvocationArgs(retryArgs) })}`);
  lines.push(...progress.artifacts.map(formatTimeoutArtifactLine));
  return lines.join("\n");
}
