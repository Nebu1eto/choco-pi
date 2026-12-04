import { parseArgvDescriptor } from "../argv-descriptor.ts";
import { hasRuntimeType } from "../parsing.ts";
import { validateToolArgs, redactInvocationArgs, redactSensitiveText } from "../runtime.ts";
import { buildAgentBrowserResultCategoryDetails } from "../results/categories.ts";
import { formatAgentBrowserDiagnosticText } from "../results/presentation/errors.ts";
import { compileAgentBrowserElectron } from "../input-modes/electron.ts";
import { compileAgentBrowserJob, compileAgentBrowserQaPreset } from "../input-modes/job.ts";
import {
  compileAgentBrowserNetworkSourceLookup,
  compileAgentBrowserSourceLookup,
  redactNetworkSourceLookupArgs,
  redactNetworkSourceLookupUrl,
} from "../input-modes/lookups.ts";
import { compileAgentBrowserSemanticAction } from "../input-modes/semantic-action.ts";
import {
  AGENT_BROWSER_SCRIPT_MAX_TIMEOUT_MS,
  compileAgentBrowserScript,
  type CompiledAgentBrowserScript,
} from "../input-modes/script.ts";
import type { AgentBrowserToolResult } from "./browser-run/types.ts";
import {
  type CompiledAgentBrowserElectron,
  type CompiledAgentBrowserJob,
  type CompiledAgentBrowserNetworkSourceLookup,
  type CompiledAgentBrowserQaPreset,
  type CompiledAgentBrowserSemanticAction,
  type CompiledAgentBrowserSourceLookup,
} from "../input-modes/types.ts";
interface ExplicitEvalStdin {
  args: string[];
  stdin?: string;
}

export interface AgentBrowserExecuteParams {
  args?: string[];
  electron?: unknown;
  job?: unknown;
  network_source_lookup?: unknown;
  output_path?: string;
  qa?: unknown;
  script?: unknown;
  semantic_action?: unknown;
  session_mode?: "auto" | "fresh";
  source_lookup?: unknown;
  stdin?: string;
  timeout_ms?: number;
}

export type ResolvedAgentBrowserInputKind =
  | "args"
  | "electron"
  | "job"
  | "networkSourceLookup"
  | "qa"
  | "script"
  | "semanticAction"
  | "sourceLookup";

type ResolvedAgentBrowserInputModeFields = {
  compiledElectron?: CompiledAgentBrowserElectron;
  compiledGeneratedBatch?:
    | CompiledAgentBrowserJob
    | CompiledAgentBrowserNetworkSourceLookup
    | CompiledAgentBrowserSourceLookup;
  compiledJob?: CompiledAgentBrowserJob;
  compiledNetworkSourceLookup?: CompiledAgentBrowserNetworkSourceLookup;
  compiledQaPreset?: CompiledAgentBrowserQaPreset;
  compiledSemanticAction?: CompiledAgentBrowserSemanticAction;
  compiledSourceLookup?: CompiledAgentBrowserSourceLookup;
  redactedCompiledElectron?: CompiledAgentBrowserElectron;
  redactedCompiledJob?: CompiledAgentBrowserJob;
  redactedCompiledNetworkSourceLookup?: CompiledAgentBrowserNetworkSourceLookup;
  redactedCompiledQaPreset?: CompiledAgentBrowserQaPreset;
  redactedCompiledSemanticAction?: CompiledAgentBrowserSemanticAction;
  redactedCompiledSourceLookup?: CompiledAgentBrowserSourceLookup;
};

interface ResolvedAgentBrowserInputBase {
  redactedArgs: string[];
  toolArgs: string[];
  toolStdin?: string;
}

interface ResolvedAgentBrowserValidInputBase extends ResolvedAgentBrowserInputBase {
  status: "valid";
  validationError?: undefined;
}

export interface ResolvedAgentBrowserInvalidInput
  extends ResolvedAgentBrowserInputBase, ResolvedAgentBrowserInputModeFields {
  attemptedKind?: ResolvedAgentBrowserInputKind;
  kind: "invalid";
  status: "invalid";
  validationError: string;
}

export type ResolvedAgentBrowserValidInput =
  | (ResolvedAgentBrowserValidInputBase & {
      kind: "args";
    })
  | (ResolvedAgentBrowserValidInputBase & {
      compiledElectron: CompiledAgentBrowserElectron;
      kind: "electron";
      redactedCompiledElectron: CompiledAgentBrowserElectron;
    })
  | (ResolvedAgentBrowserValidInputBase & {
      compiledGeneratedBatch: CompiledAgentBrowserJob;
      compiledJob: CompiledAgentBrowserJob;
      kind: "job";
      redactedCompiledJob: CompiledAgentBrowserJob;
    })
  | (ResolvedAgentBrowserValidInputBase & {
      compiledGeneratedBatch: CompiledAgentBrowserNetworkSourceLookup;
      compiledNetworkSourceLookup: CompiledAgentBrowserNetworkSourceLookup;
      kind: "networkSourceLookup";
      redactedCompiledNetworkSourceLookup: CompiledAgentBrowserNetworkSourceLookup;
    })
  | (ResolvedAgentBrowserValidInputBase & {
      compiledGeneratedBatch: CompiledAgentBrowserQaPreset;
      compiledJob: CompiledAgentBrowserQaPreset;
      compiledQaPreset: CompiledAgentBrowserQaPreset;
      kind: "qa";
      redactedCompiledJob: CompiledAgentBrowserJob;
      redactedCompiledQaPreset: CompiledAgentBrowserQaPreset;
    })
  | (ResolvedAgentBrowserValidInputBase & {
      compiledScript: CompiledAgentBrowserScript;
      kind: "script";
    })
  | (ResolvedAgentBrowserValidInputBase & {
      compiledSemanticAction: CompiledAgentBrowserSemanticAction;
      kind: "semanticAction";
      redactedCompiledSemanticAction: CompiledAgentBrowserSemanticAction;
    })
  | (ResolvedAgentBrowserValidInputBase & {
      compiledGeneratedBatch: CompiledAgentBrowserSourceLookup;
      compiledSourceLookup: CompiledAgentBrowserSourceLookup;
      kind: "sourceLookup";
      redactedCompiledSourceLookup: CompiledAgentBrowserSourceLookup;
    });

export type ResolvedAgentBrowserInput =
  | ResolvedAgentBrowserInvalidInput
  | ResolvedAgentBrowserValidInput;

function redactCompiledElectron(
  compiled: CompiledAgentBrowserElectron | undefined,
): CompiledAgentBrowserElectron | undefined {
  if (!compiled) return undefined;
  if (compiled.action === "list") {
    return { ...compiled, query: compiled.query ? redactSensitiveText(compiled.query) : undefined };
  }
  if (compiled.action === "launch") {
    return {
      ...compiled,
      appArgs: compiled.appArgs ? redactInvocationArgs(compiled.appArgs) : undefined,
    };
  }
  return { ...compiled };
}

function redactCompiledJob(
  compiled: CompiledAgentBrowserJob | undefined,
): CompiledAgentBrowserJob | undefined {
  const redactedSteps = compiled?.steps.map((step) => ({
    ...step,
    args: redactInvocationArgs(step.args),
  }));
  return compiled && redactedSteps
    ? {
        ...compiled,
        stdin: JSON.stringify(redactedSteps.map((step) => step.args)),
        steps: redactedSteps,
      }
    : undefined;
}

function redactCompiledSourceLookup(
  compiled: CompiledAgentBrowserSourceLookup | undefined,
): CompiledAgentBrowserSourceLookup | undefined {
  const redactedSteps = compiled?.steps.map((step) => ({
    ...step,
    args: redactInvocationArgs(step.args),
  }));
  return compiled && redactedSteps
    ? {
        ...compiled,
        stdin: JSON.stringify(redactedSteps.map((step) => step.args)),
        steps: redactedSteps,
      }
    : undefined;
}

function redactCompiledNetworkSourceLookup(
  compiled: CompiledAgentBrowserNetworkSourceLookup | undefined,
): CompiledAgentBrowserNetworkSourceLookup | undefined {
  const redactedSteps = compiled?.steps.map((step) => ({
    ...step,
    args: redactNetworkSourceLookupArgs(step.args),
  }));
  return compiled && redactedSteps
    ? {
        ...compiled,
        args: redactNetworkSourceLookupArgs(compiled.args),
        query: {
          ...compiled.query,
          filter: redactNetworkSourceLookupUrl(compiled.query.filter),
          url: redactNetworkSourceLookupUrl(compiled.query.url),
        },
        stdin: JSON.stringify(redactedSteps.map((step) => step.args)),
        steps: redactedSteps,
      }
    : undefined;
}

function normalizeExplicitEvalStdinArgs(
  args: string[],
  stdin: string | undefined,
): ExplicitEvalStdin {
  if (stdin !== undefined) {
    return { args, stdin };
  }

  const descriptor = parseArgvDescriptor(args);
  if (descriptor.commandInfo.command !== "eval") {
    return { args, stdin };
  }

  const stdinIndex = descriptor.commandTokens.indexOf("--stdin");
  if (stdinIndex < 0 || stdinIndex >= descriptor.commandTokens.length - 1) {
    return { args, stdin };
  }

  const commandStartIndex = args.length - descriptor.commandTokens.length;
  const stdinValue = descriptor.commandTokens.slice(stdinIndex + 1).join(" ");
  return {
    args: [
      ...args.slice(0, commandStartIndex),
      ...descriptor.commandTokens.slice(0, stdinIndex + 1),
    ],
    stdin: stdinValue,
  };
}

interface CompiledInputModes {
  electronResult: Partial<ReturnType<typeof compileAgentBrowserElectron>>;
  jobResult: Partial<ReturnType<typeof compileAgentBrowserJob>>;
  networkSourceLookupResult: Partial<ReturnType<typeof compileAgentBrowserNetworkSourceLookup>>;
  qaResult: Partial<ReturnType<typeof compileAgentBrowserQaPreset>>;
  scriptResult: Partial<ReturnType<typeof compileAgentBrowserScript>>;
  semanticActionResult: Partial<ReturnType<typeof compileAgentBrowserSemanticAction>>;
  sourceLookupResult: Partial<ReturnType<typeof compileAgentBrowserSourceLookup>>;
}

interface ResolvedInputModes {
  compiledElectron: CompiledAgentBrowserElectron | undefined;
  compiledGeneratedBatch: ResolvedAgentBrowserInputModeFields["compiledGeneratedBatch"];
  compiledJob: CompiledAgentBrowserJob | undefined;
  compiledNetworkSourceLookup: CompiledAgentBrowserNetworkSourceLookup | undefined;
  compiledQaPreset: CompiledAgentBrowserQaPreset | undefined;
  compiledScript: CompiledAgentBrowserScript | undefined;
  compiledSemanticAction: CompiledAgentBrowserSemanticAction | undefined;
  compiledSourceLookup: CompiledAgentBrowserSourceLookup | undefined;
  explicitJob: CompiledAgentBrowserJob | undefined;
  hasExplicitArgs: boolean;
}

interface RedactedInputModes {
  redactedCompiledElectron: CompiledAgentBrowserElectron | undefined;
  redactedCompiledJob: CompiledAgentBrowserJob | undefined;
  redactedCompiledNetworkSourceLookup: CompiledAgentBrowserNetworkSourceLookup | undefined;
  redactedCompiledQaPreset: CompiledAgentBrowserQaPreset | undefined;
  redactedCompiledSemanticAction: CompiledAgentBrowserSemanticAction | undefined;
  redactedCompiledSourceLookup: CompiledAgentBrowserSourceLookup | undefined;
}

interface InputResolutionOptions {
  getBatchPreflightValidationError: (
    args: string[],
    stdin: string | undefined,
  ) => Promise<string | undefined>;
  managedSessionActive: boolean;
  params: AgentBrowserExecuteParams;
}

const INPUT_MODE_ERROR =
  "Provide exactly one of script, args, semantic_action, job, qa, source_lookup, network_source_lookup, or electron.";

function compileWhenPresent<Input, Result>(
  value: Input | undefined,
  compile: (value: Input) => Result,
): Partial<Result> {
  return value === undefined ? {} : compile(value);
}

function compileInputModes(params: AgentBrowserExecuteParams): CompiledInputModes {
  return {
    semanticActionResult: compileWhenPresent(
      params.semantic_action,
      compileAgentBrowserSemanticAction,
    ),
    jobResult: compileWhenPresent(params.job, compileAgentBrowserJob),
    qaResult: compileWhenPresent(params.qa, compileAgentBrowserQaPreset),
    sourceLookupResult: compileWhenPresent(params.source_lookup, compileAgentBrowserSourceLookup),
    networkSourceLookupResult: compileWhenPresent(
      params.network_source_lookup,
      compileAgentBrowserNetworkSourceLookup,
    ),
    electronResult: compileWhenPresent(params.electron, compileAgentBrowserElectron),
    scriptResult: compileWhenPresent(params.script, compileAgentBrowserScript),
  };
}

function countInputModes(compiled: CompiledInputModes, hasExplicitArgs: boolean): number {
  return [
    hasExplicitArgs,
    Boolean(compiled.semanticActionResult.compiled),
    Boolean(compiled.jobResult.compiled),
    Boolean(compiled.qaResult.compiled),
    Boolean(compiled.sourceLookupResult.compiled),
    Boolean(compiled.networkSourceLookupResult.compiled),
    Boolean(compiled.electronResult.compiled),
    Boolean(compiled.scriptResult.compiled),
  ].filter(Boolean).length;
}

function resolveInputModes(
  params: AgentBrowserExecuteParams,
  compiled: CompiledInputModes,
): ResolvedInputModes {
  const compiledQaPreset = compiled.qaResult.compiled;
  const compiledSourceLookup = compiled.sourceLookupResult.compiled;
  const compiledNetworkSourceLookup = compiled.networkSourceLookupResult.compiled;
  const compiledJob = compiled.jobResult.compiled ?? compiledQaPreset;
  return {
    compiledElectron: compiled.electronResult.compiled,
    compiledGeneratedBatch: compiledNetworkSourceLookup ?? compiledSourceLookup ?? compiledJob,
    compiledJob,
    compiledNetworkSourceLookup,
    compiledQaPreset,
    compiledScript: compiled.scriptResult.compiled,
    compiledSemanticAction: compiled.semanticActionResult.compiled,
    compiledSourceLookup,
    explicitJob: compiled.jobResult.compiled,
    hasExplicitArgs: Array.isArray(params.args),
  };
}

function resolveToolInput(
  params: AgentBrowserExecuteParams,
  modes: ResolvedInputModes,
): ResolvedAgentBrowserInputBase {
  const normalizedExplicitArgs = normalizeExplicitEvalStdinArgs(params.args ?? [], params.stdin);
  const toolArgs =
    modes.compiledElectron || modes.compiledScript
      ? []
      : (modes.compiledSemanticAction?.args ??
        modes.compiledGeneratedBatch?.args ??
        normalizedExplicitArgs.args);
  const toolStdin = modes.compiledGeneratedBatch?.stdin ?? normalizedExplicitArgs.stdin;
  return { redactedArgs: redactInvocationArgs(toolArgs), toolArgs, toolStdin };
}

function getGeneratedStdinError(
  params: AgentBrowserExecuteParams,
  modes: ResolvedInputModes,
): string | undefined {
  if (params.stdin === undefined) return undefined;
  if (modes.compiledGeneratedBatch)
    return "Do not provide stdin with job, qa, source_lookup, or network_source_lookup; those modes generate their own batch stdin.";
  if (modes.compiledElectron)
    return "Do not provide stdin with electron; electron mode is host-only or manages its own input.";
  if (modes.compiledScript)
    return "Do not provide stdin with script; browser call stdin belongs inside browser({ args, stdin }).";
  return undefined;
}

function getOutputPathError(params: AgentBrowserExecuteParams): string | undefined {
  return params.output_path !== undefined &&
    (!hasRuntimeType(params.output_path, "string") || params.output_path.trim().length === 0)
    ? "output_path must be a non-empty string when provided."
    : undefined;
}

function getTimeoutMsError(
  params: AgentBrowserExecuteParams,
  modes: ResolvedInputModes,
): string | undefined {
  const timeoutMs = params.timeout_ms;
  if (timeoutMs === undefined) return undefined;
  if (!hasRuntimeType(timeoutMs, "number") || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
    return "timeout_ms must be a positive integer when provided.";
  if (modes.compiledElectron)
    return "Use electron.timeout_ms for electron actions; top-level timeout_ms applies only to browser CLI subprocess calls.";
  if (modes.compiledScript && timeoutMs > AGENT_BROWSER_SCRIPT_MAX_TIMEOUT_MS)
    return `script timeout_ms must be ${AGENT_BROWSER_SCRIPT_MAX_TIMEOUT_MS} or less.`;
  return undefined;
}

function getScriptSessionModeError(
  params: AgentBrowserExecuteParams,
  modes: ResolvedInputModes,
): string | undefined {
  return modes.compiledScript && params.session_mode !== undefined
    ? "Do not provide session_mode with script; script always uses its own isolated session."
    : undefined;
}

function getAttachedQaSessionError(
  params: AgentBrowserExecuteParams,
  modes: ResolvedInputModes,
  managedSessionActive: boolean,
): string | undefined {
  if (!modes.compiledQaPreset?.checks.attached) return undefined;
  if (params.session_mode === "fresh")
    return "qa.attached cannot be used with session_mode=fresh; attach or launch a session first, then run qa.attached with the current session.";
  return managedSessionActive
    ? undefined
    : "qa.attached requires an active attached session. Run electron.launch or connect to an Electron debug port first.";
}

function getCompileError(compiled: CompiledInputModes): string | undefined {
  return (
    compiled.semanticActionResult.error ??
    compiled.jobResult.error ??
    compiled.qaResult.error ??
    compiled.sourceLookupResult.error ??
    compiled.networkSourceLookupResult.error ??
    compiled.electronResult.error ??
    compiled.scriptResult.error
  );
}

async function getToolArgsError(
  options: InputResolutionOptions,
  modes: ResolvedInputModes,
  toolInput: ResolvedAgentBrowserInputBase,
): Promise<string | undefined> {
  if (modes.compiledElectron || modes.compiledScript) return undefined;
  return (
    validateToolArgs(toolInput.toolArgs) ??
    (await options.getBatchPreflightValidationError(toolInput.toolArgs, toolInput.toolStdin))
  );
}

async function getInputValidationError(
  options: InputResolutionOptions,
  compiled: CompiledInputModes,
  modes: ResolvedInputModes,
  toolInput: ResolvedAgentBrowserInputBase,
): Promise<string | undefined> {
  const { params } = options;
  const inputModeError =
    countInputModes(compiled, modes.hasExplicitArgs) !== 1 ? INPUT_MODE_ERROR : undefined;
  return (
    getCompileError(compiled) ??
    inputModeError ??
    getGeneratedStdinError(params, modes) ??
    getOutputPathError(params) ??
    getTimeoutMsError(params, modes) ??
    getScriptSessionModeError(params, modes) ??
    getAttachedQaSessionError(params, modes, options.managedSessionActive) ??
    (await getToolArgsError(options, modes, toolInput))
  );
}

const ATTEMPTED_KIND_PRECEDENCE: ReadonlyArray<
  readonly [ResolvedAgentBrowserInputKind, (modes: ResolvedInputModes) => boolean]
> = [
  ["electron", (modes) => modes.compiledElectron !== undefined],
  ["script", (modes) => modes.compiledScript !== undefined],
  ["networkSourceLookup", (modes) => modes.compiledNetworkSourceLookup !== undefined],
  ["sourceLookup", (modes) => modes.compiledSourceLookup !== undefined],
  ["qa", (modes) => modes.compiledQaPreset !== undefined],
  ["job", (modes) => modes.explicitJob !== undefined],
  ["semanticAction", (modes) => modes.compiledSemanticAction !== undefined],
  ["args", (modes) => modes.hasExplicitArgs],
];

function resolveAttemptedKind(
  modes: ResolvedInputModes,
): ResolvedAgentBrowserInputKind | undefined {
  return ATTEMPTED_KIND_PRECEDENCE.find(([, present]) => present(modes))?.[0];
}

function redactInputModes(modes: ResolvedInputModes): RedactedInputModes {
  const { compiledQaPreset, compiledSemanticAction } = modes;
  const redactedCompiledJob = redactCompiledJob(modes.compiledJob);
  return {
    redactedCompiledElectron: redactCompiledElectron(modes.compiledElectron),
    redactedCompiledJob,
    redactedCompiledNetworkSourceLookup: redactCompiledNetworkSourceLookup(
      modes.compiledNetworkSourceLookup,
    ),
    redactedCompiledQaPreset:
      compiledQaPreset && redactedCompiledJob
        ? { ...redactedCompiledJob, checks: compiledQaPreset.checks }
        : undefined,
    redactedCompiledSemanticAction: compiledSemanticAction
      ? { ...compiledSemanticAction, args: redactInvocationArgs(compiledSemanticAction.args) }
      : undefined,
    redactedCompiledSourceLookup: redactCompiledSourceLookup(modes.compiledSourceLookup),
  };
}

function buildInvalidInput(
  resolvedBase: ResolvedAgentBrowserInputBase,
  modes: ResolvedInputModes,
  redacted: RedactedInputModes,
  validationError: string,
): ResolvedAgentBrowserInvalidInput {
  return {
    ...resolvedBase,
    attemptedKind: resolveAttemptedKind(modes),
    compiledElectron: modes.compiledElectron,
    compiledGeneratedBatch: modes.compiledGeneratedBatch,
    compiledJob: modes.compiledJob,
    compiledNetworkSourceLookup: modes.compiledNetworkSourceLookup,
    compiledQaPreset: modes.compiledQaPreset,
    compiledSemanticAction: modes.compiledSemanticAction,
    compiledSourceLookup: modes.compiledSourceLookup,
    kind: "invalid",
    redactedCompiledElectron: redacted.redactedCompiledElectron,
    redactedCompiledJob: redacted.redactedCompiledJob,
    redactedCompiledNetworkSourceLookup: redacted.redactedCompiledNetworkSourceLookup,
    redactedCompiledQaPreset: redacted.redactedCompiledQaPreset,
    redactedCompiledSemanticAction: redacted.redactedCompiledSemanticAction,
    redactedCompiledSourceLookup: redacted.redactedCompiledSourceLookup,
    status: "invalid",
    validationError,
  };
}

function buildGeneratedBatchInput(
  resolvedBase: ResolvedAgentBrowserInputBase,
  modes: ResolvedInputModes,
  redacted: RedactedInputModes,
): ResolvedAgentBrowserValidInput | undefined {
  const { compiledNetworkSourceLookup, compiledQaPreset, compiledSourceLookup, explicitJob } =
    modes;
  const { redactedCompiledJob, redactedCompiledNetworkSourceLookup, redactedCompiledQaPreset } =
    redacted;
  if (compiledNetworkSourceLookup && redactedCompiledNetworkSourceLookup)
    return {
      ...resolvedBase,
      compiledGeneratedBatch: compiledNetworkSourceLookup,
      compiledNetworkSourceLookup,
      kind: "networkSourceLookup",
      redactedCompiledNetworkSourceLookup,
      status: "valid",
    };
  if (compiledSourceLookup && redacted.redactedCompiledSourceLookup)
    return {
      ...resolvedBase,
      compiledGeneratedBatch: compiledSourceLookup,
      compiledSourceLookup,
      kind: "sourceLookup",
      redactedCompiledSourceLookup: redacted.redactedCompiledSourceLookup,
      status: "valid",
    };
  if (compiledQaPreset && redactedCompiledJob && redactedCompiledQaPreset)
    return {
      ...resolvedBase,
      compiledGeneratedBatch: compiledQaPreset,
      compiledJob: compiledQaPreset,
      compiledQaPreset,
      kind: "qa",
      redactedCompiledJob,
      redactedCompiledQaPreset,
      status: "valid",
    };
  if (!explicitJob || !redactedCompiledJob) return undefined;
  return {
    ...resolvedBase,
    compiledGeneratedBatch: explicitJob,
    compiledJob: explicitJob,
    kind: "job",
    redactedCompiledJob,
    status: "valid",
  };
}

function buildValidInput(
  resolvedBase: ResolvedAgentBrowserInputBase,
  modes: ResolvedInputModes,
  redacted: RedactedInputModes,
): ResolvedAgentBrowserValidInput {
  const { compiledElectron, compiledScript, compiledSemanticAction } = modes;
  const { redactedCompiledElectron, redactedCompiledSemanticAction } = redacted;
  if (compiledElectron && redactedCompiledElectron)
    return {
      ...resolvedBase,
      compiledElectron,
      kind: "electron",
      redactedCompiledElectron,
      status: "valid",
    };
  if (compiledScript) return { ...resolvedBase, compiledScript, kind: "script", status: "valid" };
  const generatedBatchInput = buildGeneratedBatchInput(resolvedBase, modes, redacted);
  if (generatedBatchInput) return generatedBatchInput;
  if (compiledSemanticAction && redactedCompiledSemanticAction)
    return {
      ...resolvedBase,
      compiledSemanticAction,
      kind: "semanticAction",
      redactedCompiledSemanticAction,
      status: "valid",
    };
  return { ...resolvedBase, kind: "args", status: "valid" };
}

export async function resolveAgentBrowserInput(
  options: InputResolutionOptions,
): Promise<ResolvedAgentBrowserInput> {
  const compiled = compileInputModes(options.params);
  const modes = resolveInputModes(options.params, compiled);
  const resolvedBase = resolveToolInput(options.params, modes);
  const validationError = await getInputValidationError(options, compiled, modes, resolvedBase);
  const redacted = redactInputModes(modes);
  if (validationError) return buildInvalidInput(resolvedBase, modes, redacted, validationError);
  return buildValidInput(resolvedBase, modes, redacted);
}

export function buildValidationFailureResult(
  input: ResolvedAgentBrowserInvalidInput,
): AgentBrowserToolResult {
  const validationError = input.validationError ?? "Invalid agent_browser input.";
  const categoryDetails = buildAgentBrowserResultCategoryDetails({
    args: input.redactedArgs,
    errorText: validationError,
    succeeded: false,
    validationError,
  });
  return {
    content: [
      {
        type: "text",
        text: categoryDetails.diagnostic
          ? `${validationError}\n\n${formatAgentBrowserDiagnosticText(categoryDetails.diagnostic)}`
          : validationError,
      },
    ],
    details: {
      args: input.redactedArgs,
      compiledElectron: input.redactedCompiledElectron,
      compiledJob: input.redactedCompiledJob,
      compiledQaPreset: input.redactedCompiledQaPreset,
      compiledSourceLookup: input.redactedCompiledSourceLookup,
      compiledNetworkSourceLookup: input.redactedCompiledNetworkSourceLookup,
      compiledSemanticAction: input.redactedCompiledSemanticAction,
      ...categoryDetails,
      validationError,
    },
    isError: true,
  };
}
