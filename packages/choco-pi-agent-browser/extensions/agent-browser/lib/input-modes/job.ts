import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import type { ArtifactVerificationSummary } from "../results/contracts.ts";
import { summarizeNetworkFailures } from "../results/network.ts";
import {
  type CompilationResult,
  type InputRecord,
  getBatchResultItems,
  getCommandNameFromBatchItem,
  getSelectValues,
  isBoolean,
  isInputRecord,
  isNonEmptyString,
  isNumber,
  isOneOf,
  isString,
  isStringArray,
  parseStringArray,
} from "./shared.ts";
import { compileAgentBrowserSemanticAction } from "./semantic-action.ts";
import {
  AGENT_BROWSER_JOB_STEP_ACTIONS,
  AGENT_BROWSER_JOB_TYPE_DELAYED_TEXT_MAX_CHARACTERS,
  AGENT_BROWSER_QA_LOAD_STATES,
  type AgentBrowserJobStepAction,
  type AgentBrowserQaPresetAnalysis,
  type CompiledAgentBrowserJob,
  type CompiledAgentBrowserJobStep,
  type CompiledAgentBrowserQaPreset,
} from "./types.ts";
import { formatAsStringConversion } from "../results/text.ts";

type RequiredJobStringResult = { error: string } | { value: string };

type CompileJobStepResult =
  | { error: string }
  | { args: string[]; extraSteps?: CompiledAgentBrowserJobStep[]; generatedFrom?: string };

type CompileJobTypeResult = { error: string } | { steps: CompiledAgentBrowserJobStep[] };

function getRequiredJobString(
  step: InputRecord,
  field: "path" | "selector" | "text" | "url",
  action: AgentBrowserJobStepAction,
): RequiredJobStringResult {
  const value = step[field];
  if (!isNonEmptyString(value)) {
    return { error: `job step ${action} requires a non-empty ${field} string.` };
  }
  return { value };
}

function compileJobClickOrFillStep(
  step: InputRecord,
  action: "click" | "fill",
): CompileJobStepResult {
  const selector = isNonEmptyString(step.selector) ? step.selector : undefined;
  const hasSelector = selector !== undefined;
  const hasLocator =
    step.locator !== undefined ||
    step.role !== undefined ||
    step.name !== undefined ||
    step.value !== undefined;
  if (hasSelector && hasLocator) {
    return {
      error: `job step ${action} must use either selector or semantic locator fields, not both.`,
    };
  }
  if (hasSelector) {
    if (action === "click") return { args: ["click", selector] };
    const text = getRequiredJobString(step, "text", action);
    if ("error" in text) return { error: text.error };
    return { args: ["fill", selector, text.value] };
  }
  if (!hasLocator) {
    return {
      error: `job step ${action} requires either a non-empty selector string or semantic locator fields.`,
    };
  }
  const compiled = compileAgentBrowserSemanticAction({
    action,
    locator: step.locator,
    name: step.name,
    role: step.role,
    text: step.text,
    value: step.value,
  });
  if (compiled.error)
    return { error: compiled.error.replaceAll("semantic_action", `job step ${action}`) };
  // SAFETY: compileAgentBrowserSemanticAction returns a compiled action whenever it does not return an error.
  const compiledAction = compiled.compiled!;
  return { args: compiledAction.args };
}

function getUnsupportedJobStepField(
  step: InputRecord,
  allowedFields: ReadonlySet<string>,
): string | undefined {
  return Object.keys(step).find((field) => !allowedFields.has(field));
}

function getUnsupportedJobStepFieldError(
  step: InputRecord,
  action: AgentBrowserJobStepAction,
  allowedFields: ReadonlySet<string>,
): string | undefined {
  const unsupportedField = getUnsupportedJobStepField(step, allowedFields);
  if (!unsupportedField) return undefined;
  const supportedFields = [...allowedFields].filter((field) => field !== "action");
  const supportedText =
    supportedFields.length > 0
      ? `supported fields are ${supportedFields.join(", ")}.`
      : "no additional fields are supported.";
  return `job step ${action} does not support ${unsupportedField}; ${supportedText}`;
}

const JOB_STEP_ALLOWED_FIELDS = {
  assert_text: new Set(["action", "text"]),
  assert_url: new Set(["action", "url"]),
  click: new Set(["action", "locator", "name", "role", "selector", "value"]),
  fill: new Set(["action", "locator", "name", "role", "selector", "text", "value"]),
  open: new Set(["action", "load_state", "url"]),
  press: new Set(["action", "press"]),
  screenshot: new Set(["action", "path"]),
  select: new Set(["action", "selector", "value", "values"]),
  snapshot: new Set(["action"]),
  type: new Set(["action", "delay_ms", "press", "selector", "text"]),
  wait: new Set(["action", "milliseconds"]),
  wait_for_download: new Set(["action", "path"]),
} satisfies Record<AgentBrowserJobStepAction, ReadonlySet<string>>;

type JobStepCompiler = (step: InputRecord, index: number) => CompileJobStepResult;

function getJobTypeOptionError(step: InputRecord): string | undefined {
  if (step.selector !== undefined && !isNonEmptyString(step.selector)) {
    return "job step type selector must be a non-empty string when provided.";
  }
  const delayMs = step.delay_ms;
  if (delayMs !== undefined && (!isNumber(delayMs) || !Number.isInteger(delayMs) || delayMs <= 0)) {
    return "job step type delay_ms must be a positive integer when provided.";
  }
  if (step.press !== undefined && !isNonEmptyString(step.press)) {
    return "job step type press must be a non-empty key string when provided.";
  }
  return undefined;
}

function getJobTypeTextError(typedChars: string[], hasDelay: boolean): string | undefined {
  if (typedChars.length === 0) return "job step type requires non-empty text.";
  if (hasDelay && typedChars.length > AGENT_BROWSER_JOB_TYPE_DELAYED_TEXT_MAX_CHARACTERS) {
    return `job step type delay_ms supports at most ${AGENT_BROWSER_JOB_TYPE_DELAYED_TEXT_MAX_CHARACTERS} characters; split longer text into shorter calls or omit delay_ms.`;
  }
  return undefined;
}

function buildDelayedTypingSteps(
  selector: string | undefined,
  typedChars: string[],
  delayMs: number,
): CompiledAgentBrowserJobStep[] {
  const steps: CompiledAgentBrowserJobStep[] = [];
  if (selector !== undefined)
    steps.push({ action: "type", args: ["focus", selector], generatedFrom: "type.selector" });
  for (const [index, char] of typedChars.entries()) {
    steps.push({
      action: "type",
      args: ["keyboard", "type", char],
      generatedFrom: "type.delay_ms",
    });
    if (index < typedChars.length - 1)
      steps.push({
        action: "wait",
        args: ["wait", String(delayMs)],
        generatedFrom: "type.delay_ms",
      });
  }
  return steps;
}

function compileJobTypeSteps(step: InputRecord): CompileJobTypeResult {
  const text = getRequiredJobString(step, "text", "type");
  if ("error" in text) return { error: text.error };
  const optionError = getJobTypeOptionError(step);
  if (optionError) return { error: optionError };
  const typedText = text.value;
  const typedChars = Array.from(typedText);
  const delayMs = isNumber(step.delay_ms) ? step.delay_ms : undefined;
  const textError = getJobTypeTextError(typedChars, delayMs !== undefined);
  if (textError) return { error: textError };
  const selector = isString(step.selector) ? step.selector : undefined;
  const compiledSteps: CompiledAgentBrowserJobStep[] =
    delayMs === undefined
      ? [
          {
            action: "type",
            args:
              selector === undefined
                ? ["keyboard", "type", typedText]
                : ["type", selector, typedText],
          },
        ]
      : buildDelayedTypingSteps(selector, typedChars, delayMs);
  if (isString(step.press))
    compiledSteps.push({
      action: "type",
      args: ["press", step.press],
      generatedFrom: "type.press",
    });
  return { steps: compiledSteps };
}

function compileOpenJobStep(step: InputRecord, index: number): CompileJobStepResult {
  const result = getRequiredJobString(step, "url", "open");
  if ("error" in result) return { error: result.error };
  const extraSteps: CompiledAgentBrowserJobStep[] = [];
  if (step.load_state !== undefined) {
    if (!isOneOf(step.load_state, AGENT_BROWSER_QA_LOAD_STATES)) {
      return {
        error: `job.steps[${index}].load_state must be one of: ${AGENT_BROWSER_QA_LOAD_STATES.join(", ")}.`,
      };
    }
    extraSteps.push({
      action: "wait",
      args: ["wait", "--load", step.load_state],
      generatedFrom: "open.load_state",
    });
  }
  return { args: ["open", result.value], extraSteps };
}

function compileClickJobStep(step: InputRecord): CompileJobStepResult {
  return compileJobClickOrFillStep(step, "click");
}

function compileFillJobStep(step: InputRecord): CompileJobStepResult {
  return compileJobClickOrFillStep(step, "fill");
}

function compileTypeJobStep(step: InputRecord): CompileJobStepResult {
  const result = compileJobTypeSteps(step);
  if ("error" in result) return { error: result.error };
  const [firstStep, ...extraSteps] = result.steps;
  if (!firstStep) return { error: "job step type produced no executable steps." };
  return { args: firstStep.args, extraSteps, generatedFrom: firstStep.generatedFrom };
}

function compilePressJobStep(step: InputRecord): CompileJobStepResult {
  const press = step.press;
  if (!isNonEmptyString(press)) {
    return { error: "job step press requires a non-empty press key string." };
  }
  return { args: ["press", press] };
}

function compileSelectJobStep(step: InputRecord, index: number): CompileJobStepResult {
  const selector = getRequiredJobString(step, "selector", "select");
  if ("error" in selector) return { error: selector.error };
  const values = getSelectValues(step, `job.steps[${index}]`);
  if ("error" in values) return { error: values.error };
  return { args: ["select", selector.value, ...values.values] };
}

function compileWaitJobStep(step: InputRecord): CompileJobStepResult {
  const milliseconds = step.milliseconds;
  if (!isNumber(milliseconds) || !Number.isInteger(milliseconds) || milliseconds <= 0) {
    return { error: "job step wait requires a positive integer milliseconds value." };
  }
  return { args: ["wait", String(milliseconds)] };
}

function compileAssertTextJobStep(step: InputRecord): CompileJobStepResult {
  const result = getRequiredJobString(step, "text", "assert_text");
  if ("error" in result) return { error: result.error };
  return { args: ["wait", "--text", result.value] };
}

function compileAssertUrlJobStep(step: InputRecord): CompileJobStepResult {
  const result = getRequiredJobString(step, "url", "assert_url");
  if ("error" in result) return { error: result.error };
  return { args: ["wait", "--url", result.value] };
}

function compilePathArtifactJobStep(
  step: InputRecord,
  action: "screenshot" | "wait_for_download",
): CompileJobStepResult {
  const result = getRequiredJobString(step, "path", action);
  if ("error" in result) return { error: result.error };
  return {
    args:
      action === "wait_for_download"
        ? ["wait", "--download", result.value]
        : ["screenshot", result.value],
  };
}

const JOB_STEP_COMPILERS = {
  assert_text: compileAssertTextJobStep,
  assert_url: compileAssertUrlJobStep,
  click: compileClickJobStep,
  fill: compileFillJobStep,
  open: compileOpenJobStep,
  press: compilePressJobStep,
  screenshot: (step) => compilePathArtifactJobStep(step, "screenshot"),
  select: compileSelectJobStep,
  snapshot: () => ({ args: ["snapshot", "-i"] }),
  type: compileTypeJobStep,
  wait: compileWaitJobStep,
  wait_for_download: (step) => compilePathArtifactJobStep(step, "wait_for_download"),
} satisfies Record<AgentBrowserJobStepAction, JobStepCompiler>;

export function compileAgentBrowserJob(
  input: RuntimeValue,
): CompilationResult<CompiledAgentBrowserJob> {
  if (!isInputRecord(input)) {
    return { error: "job must be an object." };
  }
  const rawFailFast = input.fail_fast;
  if (rawFailFast !== undefined && !isBoolean(rawFailFast)) {
    return { error: "job.fail_fast must be a boolean when provided." };
  }
  const failFast = rawFailFast !== false;
  const rawSteps = input.steps;
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    return { error: "job.steps must be a non-empty array." };
  }
  const steps: CompiledAgentBrowserJobStep[] = [];
  for (const [index, rawStep] of rawSteps.entries()) {
    if (!isInputRecord(rawStep)) {
      return { error: `job.steps[${index}] must be an object.` };
    }
    const action = rawStep.action;
    if (!isOneOf(action, AGENT_BROWSER_JOB_STEP_ACTIONS)) {
      return {
        error: `job.steps[${index}].action must be one of: ${AGENT_BROWSER_JOB_STEP_ACTIONS.join(", ")}.`,
      };
    }
    const jobAction: AgentBrowserJobStepAction = action;
    const compile: JobStepCompiler = JOB_STEP_COMPILERS[jobAction];
    const unsupportedFieldError = getUnsupportedJobStepFieldError(
      rawStep,
      jobAction,
      JOB_STEP_ALLOWED_FIELDS[jobAction],
    );
    if (unsupportedFieldError) return { error: `job.steps[${index}]: ${unsupportedFieldError}` };
    const compiledStep: CompileJobStepResult = compile(rawStep, index);
    if ("error" in compiledStep)
      return {
        error: compiledStep.error.startsWith(`job.steps[${index}]`)
          ? compiledStep.error
          : `job.steps[${index}]: ${compiledStep.error}`,
      };
    steps.push(
      { action: jobAction, args: compiledStep.args, generatedFrom: compiledStep.generatedFrom },
      ...(compiledStep.extraSteps ?? []),
    );
  }
  return {
    compiled: {
      args: failFast ? ["batch", "--bail"] : ["batch"],
      failFast,
      stdin: JSON.stringify(steps.map((step) => step.args)),
      steps,
    },
  };
}

export function isHttpOrHttpsUrl(url: string): boolean {
  try {
    const protocol = new URL(url).protocol;
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

function describeQaChecksRun(checks: CompiledAgentBrowserQaPreset["checks"]): string {
  const parts = [`load:${checks.loadState}`];
  if (checks.expectedText.length > 0) parts.push(`text×${checks.expectedText.length}`);
  if (checks.expectedSelector) parts.push("selector");
  if (checks.checkNetwork) parts.push("network");
  if (checks.checkConsole) parts.push("console");
  if (checks.checkErrors) parts.push("errors");
  if (checks.diagnosticsResetAtStart) parts.push("diagnostics-reset");
  else if (checks.checkNetwork || checks.checkConsole || checks.checkErrors)
    parts.push("attached-diagnostics-preserved");
  if (checks.screenshotPath) parts.push("screenshot");
  return parts.join(", ");
}

export interface QaPageContext {
  title?: string;
  url?: string;
}

export function extractQaPageContext(options: {
  attachedTarget?: QaPageContext;
  batchData?: unknown;
  compiled?: CompiledAgentBrowserQaPreset;
}): QaPageContext {
  if (options.attachedTarget?.title || options.attachedTarget?.url) {
    return { title: options.attachedTarget.title, url: options.attachedTarget.url };
  }
  for (const item of getBatchResultItems(options.batchData)) {
    if (getCommandNameFromBatchItem(item) !== "open" || !isInputRecord(item.result)) continue;
    const url = isString(item.result.url) ? item.result.url : undefined;
    const title = isString(item.result.title) ? item.result.title : undefined;
    if (url || title) return { title, url };
  }
  if (options.compiled?.checks.url) {
    return { url: options.compiled.checks.url };
  }
  return {};
}

function qaChecksDiagnostics(checks: CompiledAgentBrowserQaPreset["checks"]): boolean {
  return checks.checkNetwork || checks.checkConsole || checks.checkErrors;
}

function formatQaDiagnosticScopeLine(
  checks: CompiledAgentBrowserQaPreset["checks"],
): string | undefined {
  if (!qaChecksDiagnostics(checks)) return undefined;
  if (checks.diagnosticsResetAtStart)
    return "Diagnostic isolation: URL QA clears enabled network/console buffers, then snapshots any page-error residue before opening the target. Only unchanged residue is ignored because upstream page-error clear is not reliable.";
  if (checks.attached)
    return "Attached diagnostics: existing upstream session console/network/error buffers were preserved; rows may include events from before qa.attached started.";
  return undefined;
}

function formatQaScreenshotLine(
  screenshotPath: string,
  verification: ArtifactVerificationSummary | undefined,
): string {
  return verification
    ? `Screenshot: ${screenshotPath} (${verification.verifiedCount}/${verification.artifacts.length} verified on disk)`
    : `Screenshot: ${screenshotPath}`;
}

export function buildQaCompactPassText(options: {
  artifactVerification?: ArtifactVerificationSummary;
  batchStepCount: number;
  checks: CompiledAgentBrowserQaPreset["checks"];
  page?: { title?: string; url?: string };
  qaPreset: AgentBrowserQaPresetAnalysis;
}): string {
  const { batchStepCount, checks } = options;
  const lines = [options.qaPreset.summary];
  const pageParts = [options.page?.title, options.page?.url].filter(
    (part): part is string => isString(part) && part.length > 0,
  );
  if (pageParts.length > 0) lines.push(`Page: ${pageParts.join(" — ")}`);
  lines.push(
    `Checks run: ${describeQaChecksRun(checks)} (${batchStepCount} batch step${batchStepCount === 1 ? "" : "s"})`,
  );
  const diagnosticScopeLine = formatQaDiagnosticScopeLine(checks);
  if (diagnosticScopeLine) lines.push(diagnosticScopeLine);
  if (checks.screenshotPath) {
    lines.push(formatQaScreenshotLine(checks.screenshotPath, options.artifactVerification));
  }
  lines.push("Full diagnostic matrix: see details.qaPreset and details.batchSteps.");
  return lines.join("\n");
}

export function buildQaCompactFailureText(options: {
  batchStepCount: number;
  checks: CompiledAgentBrowserQaPreset["checks"];
  page?: { title?: string; url?: string };
  qaPreset: AgentBrowserQaPresetAnalysis;
}): string {
  const lines = [options.qaPreset.summary];
  const pageParts = [options.page?.title, options.page?.url].filter(
    (part): part is string => isString(part) && part.length > 0,
  );
  if (pageParts.length > 0) lines.push(`Page: ${pageParts.join(" — ")}`);
  if (options.qaPreset.failedChecks.length > 0)
    lines.push("Failed checks:", ...options.qaPreset.failedChecks.map((failure) => `- ${failure}`));
  if (options.qaPreset.warnings.length > 0)
    lines.push("Warnings:", ...options.qaPreset.warnings.map((warning) => `- ${warning}`));
  lines.push(
    `Checks run: ${describeQaChecksRun(options.checks)} (${options.batchStepCount} batch step${options.batchStepCount === 1 ? "" : "s"})`,
  );
  lines.push("Full diagnostic matrix: see details.qaPreset and details.batchSteps.");
  return lines.join("\n");
}

const QA_VISIBLE_TEXT_TIMEOUT_MS = 5_000;

function formatQaExpectedTextPreview(text: string): string {
  return JSON.stringify(text.length > 80 ? `${text.slice(0, 77)}...` : text);
}

function buildQaVisibleTextPredicate(text: string): string {
  return `(() => {
  const expected = ${JSON.stringify(text)}.replace(/\\s+/g, " ").trim();
  if (!expected) return false;
  const root = document.body || document.documentElement;
  if (!root) return false;
  const skipTags = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "SVG"]);
  const normalize = (value) => String(value ?? "").replace(/\\s+/g, " ").trim();
  const isVisibleElement = (element) => {
    if (!(element instanceof HTMLElement)) return false;
    if (skipTags.has(element.tagName)) return false;
    const style = window.getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
    return element.getClientRects().length > 0;
  };
  const hasVisibleAncestors = (node) => {
    for (let element = node.parentElement; element; element = element.parentElement) {
      if (!isVisibleElement(element)) return false;
      if (element === root) break;
    }
    return true;
  };
  const textWalker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let visitedText = 0;
  for (let node = textWalker.nextNode(); node && visitedText < 6000; node = textWalker.nextNode(), visitedText += 1) {
    if (!hasVisibleAncestors(node)) continue;
    if (normalize(node.nodeValue).includes(expected)) return true;
  }
  const elementWalker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  let visitedElements = 0;
  for (let node = elementWalker.nextNode(); node && visitedElements < 3000; node = elementWalker.nextNode(), visitedElements += 1) {
    const element = node;
    if (!isVisibleElement(element) || !("value" in element)) continue;
    if (normalize(element.value).includes(expected)) return true;
  }
  return false;
})()`;
}

function qaVisibleTextWaitPassed(
  item: ReturnType<typeof getBatchResultItems>[number] | undefined,
  step: CompiledAgentBrowserJobStep,
): boolean | undefined {
  if (step.args[0] !== "wait" || step.args[1] !== "--fn") return undefined;
  if (!item || item.success === false) return false;
  if (isBoolean(item.result)) return item.result;
  if (isInputRecord(item.result) && isBoolean(item.result.result)) return item.result.result;
  return true;
}

function extractQaTextAssertionResultText(
  item: ReturnType<typeof getBatchResultItems>[number] | undefined,
): string | undefined {
  if (!item || item.success === false) return undefined;
  const result = item.result;
  if (isString(result)) return result;
  if (!isInputRecord(result)) return undefined;
  for (const key of ["result", "text", "value"] as const) {
    const value = result[key];
    if (isString(value)) return value;
  }
  return undefined;
}

function qaErrorSignature(error: RuntimeValue): string {
  if (isString(error)) return error;
  try {
    return JSON.stringify(error);
  } catch {
    return formatAsStringConversion(error);
  }
}

interface QaBaselineComparison<ErrorValue> {
  ignoredCount: number;
  novelErrors: ErrorValue[];
}

function subtractQaBaselineErrors<ErrorValue>(
  errors: ErrorValue[],
  baselineErrors: ErrorValue[],
): QaBaselineComparison<ErrorValue> {
  const baselineCounts = new Map<string, number>();
  for (const error of baselineErrors) {
    const signature = qaErrorSignature(error);
    baselineCounts.set(signature, (baselineCounts.get(signature) ?? 0) + 1);
  }
  let ignoredCount = 0;
  const novelErrors = errors.filter((error) => {
    const signature = qaErrorSignature(error);
    const count = baselineCounts.get(signature) ?? 0;
    if (count === 0) return true;
    baselineCounts.set(signature, count - 1);
    ignoredCount += 1;
    return false;
  });
  return { ignoredCount, novelErrors };
}

function isDiagnosticResetCommand(item: InputRecord): boolean {
  const command = item.command;
  if (!isStringArray(command)) return false;
  const [name, subcommand] = command;
  return (
    command.includes("--clear") &&
    (name === "console" || name === "errors" || (name === "network" && subcommand === "requests"))
  );
}

export function analyzeQaPresetTimeout(
  compiled: CompiledAgentBrowserQaPreset,
): AgentBrowserQaPresetAnalysis | undefined {
  if (compiled.checks.expectedText.length === 0) return undefined;
  const failedChecks = compiled.checks.expectedText.map(
    (text) => `expected text was not verified before timeout: ${formatQaExpectedTextPreview(text)}`,
  );
  return {
    failedChecks,
    passed: false,
    summary: `QA preset failed: ${failedChecks.join("; ")}.`,
    warnings: [
      "The wrapper timed out before expected-text evidence could be verified; inspect details.timeoutPartialProgress and retry with a narrower readiness condition if the page was still loading.",
    ],
  };
}

type QaBatchItem = ReturnType<typeof getBatchResultItems>[number];

interface QaFindings {
  failedChecks: string[];
  warnings: string[];
}

interface QaErrorBaseline {
  errors: RuntimeValue[];
  index: number;
}

function getQaErrorBaseline(
  items: QaBatchItem[],
  compiled: CompiledAgentBrowserQaPreset | undefined,
): QaErrorBaseline {
  const index =
    compiled?.checks.diagnosticsResetAtStart && compiled.checks.checkErrors
      ? compiled.steps.findIndex((step) => step.generatedFrom === "qa.error_baseline_after_clear")
      : -1;
  const baselineItem = index >= 0 ? items[index] : undefined;
  const baselineResult = isInputRecord(baselineItem?.result) ? baselineItem.result : undefined;
  return {
    errors: Array.isArray(baselineResult?.errors) ? baselineResult.errors : [],
    index,
  };
}

function analyzeQaErrorsResult(
  result: InputRecord,
  baseline: QaErrorBaseline,
  findings: QaFindings,
): void {
  if (!Array.isArray(result.errors) || result.errors.length === 0) return;
  const { ignoredCount, novelErrors } = subtractQaBaselineErrors(result.errors, baseline.errors);
  if (novelErrors.length > 0) findings.failedChecks.push(`${novelErrors.length} page error(s)`);
  if (ignoredCount > 0)
    findings.warnings.push(
      `${ignoredCount} post-clear page error residue row(s) ignored as unchanged`,
    );
}

function isConsoleErrorMessage(message: RuntimeValue): boolean {
  return (
    isInputRecord(message) &&
    /error/i.test(formatAsStringConversion(message.type ?? message.level ?? ""))
  );
}

function analyzeQaConsoleResult(result: InputRecord, findings: QaFindings): void {
  if (!Array.isArray(result.messages)) return;
  const errorCount = result.messages.filter(isConsoleErrorMessage).length;
  if (errorCount > 0) findings.failedChecks.push(`${errorCount} console error message(s)`);
}

function analyzeQaNetworkResult(result: InputRecord, findings: QaFindings): void {
  if (!Array.isArray(result.requests)) return;
  const networkFailures = summarizeNetworkFailures(result.requests);
  if (networkFailures.actionableCount > 0)
    findings.failedChecks.push(
      `${networkFailures.actionableCount} actionable failed network request(s)`,
    );
  if (networkFailures.benignCount > 0)
    findings.warnings.push(
      `${networkFailures.benignCount} benign network request failure(s) ignored`,
    );
}

function analyzeQaDiagnosticItem(
  item: QaBatchItem,
  baseline: QaErrorBaseline,
  findings: QaFindings,
): void {
  const result = isInputRecord(item.result) ? item.result : undefined;
  if (!result) return;
  const commandName = getCommandNameFromBatchItem(item);
  if (commandName === "errors") analyzeQaErrorsResult(result, baseline, findings);
  if (commandName === "console") analyzeQaConsoleResult(result, findings);
  if (commandName === "network") analyzeQaNetworkResult(result, findings);
}

function analyzeQaExpectedText(
  items: QaBatchItem[],
  compiled: CompiledAgentBrowserQaPreset,
  findings: QaFindings,
): void {
  let expectedTextIndex = 0;
  compiled.steps.forEach((step, index) => {
    if (step.action !== "assert_text") return;
    const expected = compiled.checks.expectedText[expectedTextIndex++];
    if (!expected) return;
    if (qaVisibleTextWaitPassed(items[index], step) === true) return;
    const actual = extractQaTextAssertionResultText(items[index]);
    if (!actual || !actual.includes(expected))
      findings.failedChecks.push(
        `expected text not found: ${formatQaExpectedTextPreview(expected)}`,
      );
  });
}

function formatQaPresetSummary(failures: string[], warnings: string[]): string {
  if (failures.length > 0) return `QA preset failed: ${failures.join("; ")}.`;
  if (warnings.length > 0) return `QA preset passed with warnings: ${warnings.join("; ")}.`;
  return "QA preset passed.";
}

export function analyzeQaPresetResults(
  data: RuntimeValue,
  compiled?: CompiledAgentBrowserQaPreset,
): AgentBrowserQaPresetAnalysis | undefined {
  const items = getBatchResultItems(data);
  if (items.length === 0) return undefined;
  const findings: QaFindings = { failedChecks: [], warnings: [] };
  const baseline = getQaErrorBaseline(items, compiled);
  for (const [index, item] of items.entries()) {
    if (item.success === false) {
      findings.failedChecks.push(`${getCommandNameFromBatchItem(item) ?? "step"} failed`);
    }
    if (index === baseline.index) continue;
    if (compiled?.checks.diagnosticsResetAtStart && isDiagnosticResetCommand(item)) continue;
    analyzeQaDiagnosticItem(item, baseline, findings);
  }
  if (compiled?.checks.expectedText.length) analyzeQaExpectedText(items, compiled, findings);
  const uniqueFailures = [...new Set(findings.failedChecks)];
  const uniqueWarnings = [...new Set(findings.warnings)];
  return {
    failedChecks: uniqueFailures,
    passed: uniqueFailures.length === 0,
    summary: formatQaPresetSummary(uniqueFailures, uniqueWarnings),
    warnings: uniqueWarnings,
  };
}

type QaPresetChecks = CompiledAgentBrowserQaPreset["checks"];

type QaPresetChecksResult = { error: string } | { checks: QaPresetChecks };

const QA_EXPECTED_TEXT_ERROR =
  "qa.expected_text must be a non-empty string or array of non-empty strings when provided.";

function getQaTargetError(input: InputRecord): string | undefined {
  if (input.attached !== undefined && !isBoolean(input.attached)) {
    return "qa.attached must be a boolean when provided.";
  }
  const attached = input.attached === true;
  if (attached && input.url !== undefined) {
    return "qa.url must be omitted when qa.attached is true.";
  }
  if (!attached && !isNonEmptyString(input.url)) {
    return "qa.url must be a non-empty string.";
  }
  return undefined;
}

function parseQaExpectedText(value: InputRecord["expected_text"]): string[] | undefined {
  if (value === undefined) return [];
  const expectedText = parseStringArray(isString(value) ? [value] : value);
  if (!expectedText || expectedText.some((text) => text.trim().length === 0)) return undefined;
  return expectedText;
}

function getQaOptionError(input: InputRecord): string | undefined {
  if (input.expected_selector !== undefined && !isNonEmptyString(input.expected_selector)) {
    return "qa.expected_selector must be a non-empty string when provided.";
  }
  if (input.screenshot_path !== undefined && !isNonEmptyString(input.screenshot_path)) {
    return "qa.screenshot_path must be a non-empty string when provided.";
  }
  const invalidCheckField = (["check_console", "check_errors", "check_network"] as const).find(
    (field) => input[field] !== undefined && !isBoolean(input[field]),
  );
  if (invalidCheckField) return `qa.${invalidCheckField} must be a boolean when provided.`;
  if (input.load_state !== undefined && !isOneOf(input.load_state, AGENT_BROWSER_QA_LOAD_STATES)) {
    return `qa.load_state must be one of: ${AGENT_BROWSER_QA_LOAD_STATES.join(", ")}.`;
  }
  return undefined;
}

function getQaCheckFlag(value: InputRecord["check_console"], attached: boolean): boolean {
  return isBoolean(value) ? value : !attached;
}

function parseQaPresetChecks(input: InputRecord): QaPresetChecksResult {
  const targetError = getQaTargetError(input);
  if (targetError) return { error: targetError };
  const expectedText = parseQaExpectedText(input.expected_text);
  if (!expectedText) return { error: QA_EXPECTED_TEXT_ERROR };
  const optionError = getQaOptionError(input);
  if (optionError) return { error: optionError };
  const attached = input.attached === true;
  return {
    checks: {
      attached,
      checkConsole: getQaCheckFlag(input.check_console, attached),
      checkErrors: getQaCheckFlag(input.check_errors, attached),
      checkNetwork: getQaCheckFlag(input.check_network, attached),
      diagnosticsResetAtStart: !attached,
      expectedSelector: isString(input.expected_selector) ? input.expected_selector : undefined,
      expectedText,
      loadState: isOneOf(input.load_state, AGENT_BROWSER_QA_LOAD_STATES)
        ? input.load_state
        : "domcontentloaded",
      screenshotPath: isString(input.screenshot_path) ? input.screenshot_path : undefined,
      url: isString(input.url) ? input.url.trim() : undefined,
    },
  };
}

function buildQaDiagnosticResetSteps(checks: QaPresetChecks): CompiledAgentBrowserJobStep[] {
  if (!checks.diagnosticsResetAtStart) return [];
  const steps: CompiledAgentBrowserJobStep[] = [];
  if (checks.checkNetwork) steps.push({ action: "wait", args: ["network", "requests", "--clear"] });
  if (checks.checkConsole) steps.push({ action: "wait", args: ["console", "--clear"] });
  if (checks.checkErrors) {
    steps.push({ action: "wait", args: ["errors", "--clear"] });
    steps.push({
      action: "wait",
      args: ["errors"],
      generatedFrom: "qa.error_baseline_after_clear",
    });
  }
  return steps;
}

function buildQaPageReadySteps(checks: QaPresetChecks): CompiledAgentBrowserJobStep[] {
  const steps: CompiledAgentBrowserJobStep[] = [];
  if (!checks.attached && checks.url) steps.push({ action: "open", args: ["open", checks.url] });
  steps.push({ action: "wait", args: ["wait", "--load", checks.loadState] });
  if (checks.checkConsole || checks.checkErrors)
    steps.push({ action: "wait", args: ["wait", "150"], generatedFrom: "qa.diagnostic_settle" });
  return steps;
}

function buildQaAssertionSteps(checks: QaPresetChecks): CompiledAgentBrowserJobStep[] {
  const steps: CompiledAgentBrowserJobStep[] = checks.expectedText.map((text) => ({
    action: "assert_text",
    args: [
      "wait",
      "--fn",
      buildQaVisibleTextPredicate(text),
      "--timeout",
      String(QA_VISIBLE_TEXT_TIMEOUT_MS),
    ],
  }));
  if (checks.expectedSelector !== undefined) {
    steps.push({ action: "wait", args: ["wait", checks.expectedSelector] });
  }
  return steps;
}

function buildQaDiagnosticReadSteps(checks: QaPresetChecks): CompiledAgentBrowserJobStep[] {
  const steps: CompiledAgentBrowserJobStep[] = [];
  if (checks.checkNetwork) steps.push({ action: "wait", args: ["network", "requests"] });
  if (checks.checkConsole) steps.push({ action: "wait", args: ["console"] });
  if (checks.checkErrors) steps.push({ action: "wait", args: ["errors"] });
  if (checks.screenshotPath !== undefined)
    steps.push({ action: "screenshot", args: ["screenshot", checks.screenshotPath] });
  return steps;
}

export function compileAgentBrowserQaPreset(
  input: RuntimeValue,
): CompilationResult<CompiledAgentBrowserQaPreset> {
  if (!isInputRecord(input)) {
    return { error: "qa must be an object." };
  }
  const parsed = parseQaPresetChecks(input);
  if ("error" in parsed) return { error: parsed.error };
  const { checks } = parsed;
  const steps = [
    ...buildQaDiagnosticResetSteps(checks),
    ...buildQaPageReadySteps(checks),
    ...buildQaAssertionSteps(checks),
    ...buildQaDiagnosticReadSteps(checks),
  ];
  return {
    compiled: {
      args: ["batch", "--bail"],
      checks,
      failFast: true,
      stdin: JSON.stringify(steps.map((step) => step.args)),
      steps,
    },
  };
}
