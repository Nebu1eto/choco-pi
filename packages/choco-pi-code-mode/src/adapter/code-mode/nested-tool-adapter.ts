import { isBoolean, isNumber, isString } from "../../value-guards.ts";
import { conditionalProperties } from "../runtime-values.ts";
import { isBoundaryValue, isJsonObject, type BoundaryValue } from "../runtime-values.ts";
import { validateToolArguments, type JsonObject as PiJsonObject } from "@earendil-works/pi-ai";
import { arr, compile, map, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import type { CoercingValidator } from "@earendil-works/pi-schema";
import { formats } from "@earendil-works/pi-schema/formats";
import type {
  AgentToolResult,
  ExtensionToolContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { keyHint, keyText, type KeybindingHints } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import type { HostBoundarySchema, HostSchema } from "../../schema-bridge.ts";
import { toolCallSignature, unknownParameterHints } from "../../tools/code-mode/tool-signature.ts";

const isPiJsonObject = compile({
  type: "object",
  additionalProperties: { $ref: "#/$defs/JsonValue" },
  $defs: {
    JsonValue: {
      anyOf: [
        { type: "null" },
        { type: "boolean" },
        { type: "number", minimum: -Number.MAX_VALUE, maximum: Number.MAX_VALUE },
        { type: "string" },
        { type: "array", items: { $ref: "#/$defs/JsonValue" } },
        { type: "object", additionalProperties: { $ref: "#/$defs/JsonValue" } },
      ],
    },
  },
}).check;

const TOOL_SCOPE_SYMBOL = Symbol.for("choco-pi.tool-scope.v1");

const isShortString = compile(str({ maxLength: 256 })).check;
const RETRIEVABLE_RESERVED_KEYS = new Set(["output"]);

const RECEIVED_ARGUMENTS_MARKER = "\n\nReceived arguments:\n";
const VALIDATION_FAILURE_PREFIX = 'Validation failed for tool "';
const MAX_REPORTED_ISSUES = 3;
const MAX_ISSUE_LENGTH = 160;

import type {
  ProgrammaticCodeModeToolDefinition,
  CodeModeNestedRenderContext,
  CodeModeToolIdentity,
  ToolExecutionContext,
} from "../../tools/code-mode/types.ts";

interface NestedToolLifecycle {
  start?(id: string, input: BoundaryValue): void;
  end?(id: string): void;
}

interface NestedToolContractBase {
  kind?: "function" | "freeform";
  deferLoading?: boolean;
  toolName?: CodeModeToolIdentity;
  yieldTimeMs?: number;
  prepareInput?(input: BoundaryValue): BoundaryValue;
}

interface DirectNestedToolContract<TDetails> extends NestedToolContractBase {
  dispatch?: "direct";
  resultError?(result: AgentToolResult<TDetails>): string | undefined;
  resultValue?(result: AgentToolResult<TDetails>): BoundaryValue;
}

interface SessionNestedToolContract extends NestedToolContractBase {
  dispatch: "session";
}

type NestedToolContract<TDetails> = DirectNestedToolContract<TDetails> | SessionNestedToolContract;

/** Renderers that accept the unvalidated arguments and details Code Mode traces carry. */
export type BoundaryToolRenderers = Pick<
  ToolDefinition<HostBoundarySchema>,
  "renderCall" | "renderResult"
>;

type NestedSourceTool<TParams extends HostSchema, TDetails> = ToolDefinition<TParams, TDetails> &
  BoundaryToolRenderers;

type NestedRenderers = Pick<ProgrammaticCodeModeToolDefinition, "renderCall" | "renderResult">;

function ignoreInvalidation(): void {}

interface HostToolRenderContext<TArgs> extends KeybindingHints {
  args: TArgs;
  toolCallId: string;
  invalidate: () => void;
  lastComponent: Component | undefined;
  state: undefined;
  cwd: string;
  executionStarted: boolean;
  argsComplete: boolean;
  isPartial: boolean;
  expanded: boolean;
  showImages: boolean;
  isError: boolean;
  durationMs: undefined;
  outputPad: number;
}

function hostRenderContext<TArgs>(
  context: CodeModeNestedRenderContext,
  args: TArgs,
): HostToolRenderContext<TArgs> {
  return {
    args,
    toolCallId: context.toolCallId ?? "",
    invalidate: context.invalidate ?? ignoreInvalidation,
    lastComponent: undefined,
    state: undefined,
    cwd: context.cwd ?? "",
    executionStarted: false,
    argsComplete: false,
    isPartial: false,
    expanded: context.expanded ?? false,
    showImages: context.showImages ?? true,
    isError: context.isError ?? false,
    durationMs: undefined,
    outputPad: 0,
    keyText,
    keyHint,
  };
}

function nestedRenderers<TParams extends HostSchema, TDetails>(
  tool: NestedSourceTool<TParams, TDetails>,
  prepareInput: (input: BoundaryValue) => BoundaryValue,
): NestedRenderers {
  const renderers: NestedRenderers = {};
  if (tool.renderCall) {
    renderers.renderCall = (input, theme, context) => {
      if (!tool.renderCall) throw new Error(`${tool.name} has no call renderer`);
      const args = prepareInput(isBoundaryValue(input) ? input : undefined);
      return tool.renderCall(args, theme, hostRenderContext(context, args));
    };
  }
  if (tool.renderResult) {
    renderers.renderResult = (result, options, theme, context) => {
      if (!tool.renderResult) throw new Error(`${tool.name} has no result renderer`);
      const args = isBoundaryValue(context.args) ? context.args : undefined;
      return tool.renderResult(
        { content: result.content, details: result.details },
        options,
        theme,
        hostRenderContext(context, args),
      );
    };
  }
  return renderers;
}

const READ_TEXT_PATH_HINT =
  " read_text accepts UI refs, not filesystem paths; use an available filesystem reader for files.";

function nestedToolMetadata<TParams extends HostSchema, TDetails>(
  tool: NestedSourceTool<TParams, TDetails>,
  contract: NestedToolContract<TDetails>,
  kind: "function" | "freeform",
) {
  return {
    ...conditionalProperties(Boolean(contract.toolName), { toolName: contract.toolName }),
    ...conditionalProperties(contract.yieldTimeMs !== undefined, {
      yieldTimeMs: contract.yieldTimeMs,
    }),
    ...conditionalProperties(kind === "function", { inputSchema: tool.parameters }),
    ...conditionalProperties(tool.exposure !== undefined, { exposure: tool.exposure }),
    ...conditionalProperties(tool.namespace !== undefined, { namespace: tool.namespace }),
    ...conditionalProperties(
      tool.promptGuidelines !== undefined && tool.promptGuidelines.length > 0,
      { promptGuidelines: tool.promptGuidelines },
    ),
    ...conditionalProperties(
      tool.outputSchema !== undefined && isBoundaryValue(tool.outputSchema),
      { outputSchema: tool.outputSchema },
    ),
  };
}

function assertSessionAvailable<TDetails>(
  toolName: string,
  contract: NestedToolContract<TDetails>,
  extensionContext: ExtensionToolContext,
): void {
  if (contract.dispatch !== "session" || isInSessionToolScope(extensionContext, toolName)) return;
  throw new Error(
    `Code mode tool error [not_available]: ${toolName} is not available to this session.`,
  );
}

function schemaInputFor<TParams extends HostSchema, TDetails>(
  tool: NestedSourceTool<TParams, TDetails>,
  input: BoundaryValue,
): BoundaryValue {
  const parsedInput = isBoundaryValue(input) ? input : undefined;
  const validator = parameterValidator(tool.parameters);
  const noArguments = parsedInput === undefined || (parsedInput === null && !validator.check(null));
  return noArguments && validator.check({}) ? {} : parsedInput;
}

function invalidArgumentsError<TParams extends HostSchema, TDetails>(
  tool: NestedSourceTool<TParams, TDetails>,
  contract: NestedToolContract<TDetails>,
  prepared: BoundaryValue,
  issues: string,
): Error {
  const hint = tool.name === "read_text" ? READ_TEXT_PATH_HINT : "";
  const guidance = contract.dispatch === "session" ? bridgedArgumentGuidance(tool, prepared) : "";
  const detail = issues ? ` (${issues})` : "";
  return new Error(
    `Code mode tool error [invalid_arguments]: ${tool.name} prepared input does not match its registered schema${detail}.${guidance}${hint}`,
  );
}

function prepareNestedArguments<TParams extends HostSchema, TDetails>(
  tool: NestedSourceTool<TParams, TDetails>,
  contract: NestedToolContract<TDetails>,
  input: BoundaryValue,
) {
  const schemaInput = schemaInputFor(tool, input);
  const toolInput = contract.prepareInput ? contract.prepareInput(schemaInput) : schemaInput;
  const prepared = tool.prepareArguments ? tool.prepareArguments(toolInput) : toolInput;
  const validation = validateBridgedArguments(
    tool,
    isBoundaryValue(prepared) ? prepared : undefined,
  );
  if (!validation.ok) throw invalidArgumentsError(tool, contract, prepared, validation.issues);
  return { toolInput, validated: validation.value };
}

interface NestedInvocation {
  readonly toolCallId: string;
  readonly extensionContext: ExtensionToolContext;
  readonly context: ToolExecutionContext;
  readonly signal: AbortSignal;
}

async function runSessionTool(
  toolName: string,
  toolInput: BoundaryValue,
  invocation: NestedInvocation,
): Promise<BoundaryValue> {
  const { extensionContext, context, signal } = invocation;
  const outcome = await extensionContext.executeTool(toolName, toolInput, {
    signal,
    onUpdate: (update) => {
      forwardUpdate(update, context);
    },
  });
  const result: AgentToolResult<unknown> = outcome.result;
  const structured = structuredResult(result);
  if (outcome.isError && structured === undefined)
    throw new Error(resultText(result) || `${toolName} failed`);
  context.captureResult?.(result);
  return structured !== undefined ? structured : compactNestedResult(result);
}

async function runDirectTool<TParams extends HostSchema, TDetails>(
  tool: NestedSourceTool<TParams, TDetails>,
  direct: DirectNestedToolContract<TDetails> | undefined,
  validated: ExecuteParams<TParams, TDetails, unknown>,
  invocation: NestedInvocation,
): Promise<BoundaryValue> {
  const { toolCallId, extensionContext, context, signal } = invocation;
  const result = await tool.execute(
    toolCallId,
    validated,
    signal,
    (update) => {
      forwardUpdate(update, context);
    },
    extensionContext,
  );
  const resultError = direct?.resultError?.(result);
  if (resultError) throw new Error(resultError);
  context.captureResult?.(result);
  const customValue = direct?.resultValue?.(result);
  return customValue !== undefined ? customValue : compactNestedResult(result);
}

function nestedInvoke<TParams extends HostSchema, TDetails>(
  tool: NestedSourceTool<TParams, TDetails>,
  lifecycle: NestedToolLifecycle,
  contract: NestedToolContract<TDetails>,
): ProgrammaticCodeModeToolDefinition["invoke"] {
  return async (input, context, signal) => {
    if (signal.aborted) throw new Error(`${tool.name} aborted`);
    const extensionContext = requireExtensionContext(context);
    assertSessionAvailable(tool.name, contract, extensionContext);
    const { toolInput, validated } = prepareNestedArguments(tool, contract, input);
    if (isSignalAborted(signal)) throw new Error(`${tool.name} aborted`);
    const blockReason = sessionToolCallBlock(extensionContext, tool.name, validated);
    if (blockReason !== undefined)
      throw new Error(`Code mode tool error [blocked]: ${blockReason}`);
    const toolCallId = context.toolCallId ?? `code-mode-${tool.name}`;
    lifecycle.start?.(toolCallId, isBoundaryValue(validated) ? validated : undefined);
    context.refreshTrace?.();
    const invocation: NestedInvocation = { toolCallId, extensionContext, context, signal };
    try {
      if (contract.dispatch !== "session") {
        return await runDirectTool(tool, contract, validated, invocation);
      }
      if (isSessionCallable(extensionContext, tool.name)) {
        return await runSessionTool(tool.name, toolInput, invocation);
      }
      return await runDirectTool(tool, undefined, validated, invocation);
    } finally {
      lifecycle.end?.(toolCallId);
    }
  };
}

export function toNestedTool<TParams extends HostSchema, TDetails>(
  tool: NestedSourceTool<TParams, TDetails>,
  usage: string,
  lifecycle: NestedToolLifecycle = {},
  contract: NestedToolContract<TDetails> = {},
): ProgrammaticCodeModeToolDefinition {
  const kind = contract.kind ?? "function";
  const prepareInput = (input: BoundaryValue) =>
    contract.prepareInput ? contract.prepareInput(input) : input;
  return {
    name: tool.name,
    label: tool.label,
    usage,
    description: tool.description,
    deferLoading: contract.deferLoading === true,
    kind,
    ...nestedToolMetadata(tool, contract, kind),
    ...nestedRenderers(tool, prepareInput),
    invoke: nestedInvoke(tool, lifecycle, contract),
  };
}

type BridgeCandidate = BoundaryValue | undefined;

function bridgedArgumentGuidance<TParams extends HostSchema, TDetails, TState>(
  tool: ToolDefinition<TParams, TDetails, TState>,
  prepared: BoundaryValue,
): string {
  const schema = isBoundaryValue(tool.parameters) ? tool.parameters : undefined;
  const unknownKeys = unknownParameterHints(schema, prepared);
  const signature = toolCallSignature(tool.name, schema);
  return [
    unknownKeys.length > 0 ? ` Unknown keys: ${unknownKeys.join(", ")}.` : "",
    signature ? ` Expected: tools.${signature}.` : "",
  ].join("");
}

type ExecuteParams<TParams extends HostSchema, TDetails, TState> = Parameters<
  ToolDefinition<TParams, TDetails, TState>["execute"]
>[1];

type BridgedArguments<TParams extends HostSchema, TDetails, TState> =
  | { ok: true; value: ExecuteParams<TParams, TDetails, TState> }
  | { ok: false; issues: string };

function matchesToolParameters<TParams extends HostSchema, TDetails, TState>(
  tool: ToolDefinition<TParams, TDetails, TState>,
  value: BridgeCandidate,
): value is ExecuteParams<TParams, TDetails, TState> {
  return parameterValidator(tool.parameters).check(value);
}

function validateBridgedArguments<TParams extends HostSchema, TDetails, TState>(
  tool: ToolDefinition<TParams, TDetails, TState>,
  prepared: BridgeCandidate,
): BridgedArguments<TParams, TDetails, TState> {
  if (isJsonObject(prepared)) {
    try {
      const cloned = structuredClone(prepared);
      if (!isPiJsonObjectValue(cloned)) {
        return { ok: false, issues: describeSchemaIssues(tool.parameters, cloned) };
      }
      const normalized: unknown = validateToolArguments(
        { name: tool.name, description: tool.description, parameters: tool.parameters },
        { type: "toolCall", id: `code-mode-${tool.name}`, name: tool.name, arguments: cloned },
      );
      const validated: BridgeCandidate = isBoundaryValue(normalized) ? normalized : undefined;
      if (matchesToolParameters(tool, validated)) return { ok: true, value: validated };
      return { ok: false, issues: describeSchemaIssues(tool.parameters, validated) };
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (message.startsWith(VALIDATION_FAILURE_PREFIX)) {
        const schemaIssues = describeSchemaIssues(tool.parameters, prepared);
        return { ok: false, issues: schemaIssues || describeNativeIssues(message) };
      }
      throw error;
    }
  }
  if (matchesToolParameters(tool, prepared)) return { ok: true, value: prepared };
  return { ok: false, issues: describeSchemaIssues(tool.parameters, prepared) };
}

function isPiJsonObjectValue(value: BoundaryValue): value is PiJsonObject {
  return isPiJsonObject(value);
}

const parameterValidators = new WeakMap<HostSchema, CoercingValidator>();
function parameterValidator(schema: HostSchema): CoercingValidator {
  const cached = parameterValidators.get(schema);
  if (cached) return cached;
  const validator = compile(schema, { formats, coerce: true, unresolvedRefs: "reject" });
  parameterValidators.set(schema, validator);
  return validator;
}

function boundIssue(issue: string): string {
  const flattened = issue.replace(/\s+/g, " ").trim();
  return flattened.length > MAX_ISSUE_LENGTH
    ? `${flattened.slice(0, MAX_ISSUE_LENGTH)}…`
    : flattened;
}

const isUnionNode = compile(
  obj(
    {
      anyOf: arr(
        obj({ properties: map(obj({ const: opt(unknown()) }, { open: true })) }, { open: true }),
      ),
    },
    { open: true },
  ),
).check;
const isPropertiesNode = compile(obj({ properties: map(unknown()) }, { open: true })).check;
const isItemsNode = compile(obj({ items: unknown() }, { open: true })).check;

function pointerSegments(pointer: string): string[] {
  return pointer
    .split("/")
    .filter(Boolean)
    .map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"));
}

function unionHint(schema: HostSchema, pointer: string): string | undefined {
  let node: BoundaryValue = schema;
  for (const segment of pointerSegments(pointer)) {
    if (/^\d+$/.test(segment)) {
      if (!isItemsNode(node)) return undefined;
      node = node.items;
      continue;
    }
    if (!isPropertiesNode(node)) return undefined;
    node = node.properties[segment];
  }
  if (!isUnionNode(node)) return undefined;
  const branches = node.anyOf;
  const keys = new Map<string, string[]>();
  for (const branch of branches) {
    for (const [key, property] of Object.entries(branch.properties)) {
      if (property.const === undefined) continue;
      const values = keys.get(key) ?? [];
      values.push(JSON.stringify(property.const));
      keys.set(key, values);
    }
  }
  const [key, values] = [...keys.entries()].find(([, v]) => v.length === branches.length) ?? [];
  if (!key || !values) return undefined;
  return `expected one of the ${branches.length} shapes selected by "${key}": ${values.join(", ")}`;
}

function enclosingUnionHint(
  schema: HostSchema,
  pointer: string,
): { pointer: string; hint: string } | undefined {
  const parts = pointer.split("/");
  for (let length = parts.length; length >= 1; length -= 1) {
    const candidate = parts.slice(0, length).join("/");
    const hint = unionHint(schema, candidate);
    if (hint) return { pointer: candidate, hint };
  }
  return undefined;
}

function dottedPath(pointer: string): string {
  return pointer === "" ? "root" : pointerSegments(pointer).join(".");
}

function describeSchemaIssues(schema: HostSchema, value: BridgeCandidate): string {
  const issues: string[] = [];
  const seen = new Set<string>();
  for (const issue of parameterValidator(schema).errors(value)) {
    if (issues.length >= MAX_REPORTED_ISSUES) break;
    const union = enclosingUnionHint(schema, issue.path);
    const text = union
      ? `${dottedPath(union.pointer)}: ${union.hint}`
      : `${dottedPath(issue.path)}: ${issue.message}`;
    if (seen.has(text)) continue;
    seen.add(text);
    issues.push(boundIssue(text));
  }
  return issues.join("; ");
}

function describeNativeIssues(message: string): string {
  const [head = ""] = message.split(RECEIVED_ARGUMENTS_MARKER);
  const issues: string[] = [];
  const seen = new Set<string>();
  for (const line of head.split("\n")) {
    if (issues.length >= MAX_REPORTED_ISSUES) break;
    const issue = /^ {2}- (.+)$/.exec(line)?.[1];
    if (issue === undefined || seen.has(issue)) continue;
    seen.add(issue);
    issues.push(boundIssue(issue));
  }
  return issues.join("; ");
}

export function codeModeImageResult<TDetails>(
  result: AgentToolResult<TDetails>,
  outputHint?: string,
): BoundaryValue {
  const image = result.content.find((item) => item.type === "image");
  if (image?.type !== "image") return compactNestedResult(result);
  const detail = "detail" in image && isString(image.detail) ? image.detail : "high";
  return {
    image_url: `data:${image.mimeType};base64,${image.data}`,
    detail,
    ...conditionalProperties(Boolean(outputHint), { output_hint: outputHint }),
  };
}

export function codeModeWebResult<TDetails>(result: AgentToolResult<TDetails>): BoundaryValue {
  const details = result.details;
  if (isJsonObject(details) && "webRun" in details) {
    const webRun = details.webRun;
    if (webRun && (isJsonObject(webRun) || Array.isArray(webRun))) return webRun;
  }
  return compactNestedResult(result);
}

function requireExtensionContext(context: ToolExecutionContext): ExtensionToolContext {
  if (!context.extensionContext) throw new Error("Code-mode Pi context is unavailable");
  return context.extensionContext;
}

interface ToolScopeRegistry {
  isToolAllowed(
    sessionManager: ExtensionToolContext["sessionManager"],
    name: string,
  ): BoundaryValue;
  toolCallBlock?(
    sessionManager: ExtensionToolContext["sessionManager"],
    name: string,
    input: BoundaryValue,
  ): BoundaryValue;
}

function isToolScopeRegistry<T>(value: T): value is T & ToolScopeRegistry {
  return isJsonObject(value) && value.isToolAllowed instanceof Function;
}

function publishedToolScope(): ToolScopeRegistry | undefined {
  const descriptor: { value?: BoundaryValue } | undefined = Object.getOwnPropertyDescriptor(
    globalThis,
    TOOL_SCOPE_SYMBOL,
  );
  const registry = descriptor?.value;
  return isToolScopeRegistry(registry) ? registry : undefined;
}

function isSignalAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

function isInSessionToolScope(context: ExtensionToolContext, name: string): boolean {
  const registry = publishedToolScope();
  if (registry === undefined) return true;
  return Boolean(registry.isToolAllowed(context.sessionManager, name));
}

function sessionToolCallBlock(
  context: ExtensionToolContext,
  name: string,
  input: BoundaryValue,
): string | undefined {
  const registry = publishedToolScope();
  if (!(registry?.toolCallBlock instanceof Function)) return undefined;
  const reason = registry.toolCallBlock(context.sessionManager, name, input);
  return isString(reason) ? reason : undefined;
}

function isSessionCallable(context: ExtensionToolContext, name: string): boolean {
  return context.tools.some((candidate) => candidate.name === name);
}

function forwardUpdate<TDetails>(
  update: AgentToolResult<TDetails>,
  context: ToolExecutionContext,
): void {
  const content = update.content
    .filter((item) => isForwardableContent(item))
    .map((item) => ({ ...item }));
  context.onUpdate?.({ content, details: update.details });
}

function isForwardableContent(item: BoundaryValue): boolean {
  return isJsonObject(item) && (item.type === "text" || item.type === "image");
}

function structuredResult<TDetails>(result: AgentToolResult<TDetails>): BoundaryValue | undefined {
  const structured = result.structuredContent;
  if (structured === undefined) return undefined;
  return isBoundaryValue(structured) ? structured : undefined;
}

function resultText<TDetails>(result: AgentToolResult<TDetails>): string {
  return result.content
    .filter((item): item is { type: "text"; text: string } => item.type === "text")
    .map((item) => item.text)
    .join("\n");
}

function snakeCaseKey(key: string): string {
  return key.replace(/[A-Z]/g, (capital) => `_${capital.toLowerCase()}`);
}

function compactNestedResult<TDetails>(result: AgentToolResult<TDetails>): BoundaryValue {
  const structured = structuredResult(result);
  if (structured !== undefined) return structured;
  const images = result.content.filter((item) => item.type === "image");
  if (images.length > 0) return { content: result.content, details: result.details };
  if (isJsonObject(result.details) && "output" in result.details) return result.details;
  const retrievable = retrievableResult(result);
  if (retrievable !== undefined) return retrievable;
  return resultText(result) || "(no output)";
}

function retrievableResult<TDetails>(result: AgentToolResult<TDetails>): BoundaryValue | undefined {
  const details = result.details;
  if (!isJsonObject(details)) return undefined;
  if (!isString(details.responseId) && !isString(details.searchId)) return undefined;
  const scalars: Record<string, boolean | number | string> = {};
  for (const [key, value] of Object.entries(details)) {
    if (RETRIEVABLE_RESERVED_KEYS.has(key)) continue;
    if (!isBoolean(value) && !isNumber(value) && !isShortString(value)) continue;
    scalars[snakeCaseKey(key)] = value;
  }
  return { output: resultText(result) || "(no output)", ...scalars };
}
