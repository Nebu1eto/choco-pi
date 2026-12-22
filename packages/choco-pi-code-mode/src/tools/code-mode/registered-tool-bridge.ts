import type { AgentTool } from "@earendil-works/pi-agent-core";
import type {
  ExtensionContext,
  ExtensionRunner,
  ToolDefinition,
  ToolExposure,
  ToolInfo,
} from "@earendil-works/pi-coding-agent";
import { arr, compile, map, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import type { Static } from "@earendil-works/pi-schema";
import {
  conditionalProperties,
  isJsonObject,
  type BoundaryValue,
} from "../../adapter/runtime-values.ts";
import { toNestedTool } from "../../adapter/code-mode/nested-tool-adapter.ts";
import { isString } from "../../value-guards.ts";
import { enhanceCodeModeNestedToolError } from "./nested-tool-errors.ts";
import { authoredToolLabel } from "./tool-identity.ts";
import type { ProgrammaticCodeModeToolDefinition } from "./types.ts";

export const BRIDGE_EXCLUDED_TOOLS: ReadonlySet<string> = new Set([
  "exec",
  "wait",
  "apply_patch",
  "exec_command",
  "write_stdin",
  "view_image",
  "web__run",
  "web_run",
  "Agent",
  "get_subagent_result",
  "agent_message",
  "stop_subagent",
  "shell_start",
  "shell_read",
  "agent_browser",
]);

export const UI_TOOL_NAMES: ReadonlySet<string> = new Set([
  "find_roots",
  "observe_ui",
  "search_ui",
  "expand_ui",
  "inspect_ui",
  "act_ui",
  "read_text",
  "wait_for",
  "launch_browser",
  "navigate_browser",
  "evaluate_browser",
]);

const EDIT_WRITE_TOOLS: ReadonlySet<string> = new Set(["edit", "write"]);
const PI_BUILTIN_PATH_PREFIX = "builtin:";
const PI_BUILTIN_SOURCE = "builtin";
const PINNED_PI_BUILTIN_LABELS: ReadonlyMap<string, string> = new Map([
  ["read", "Read file"],
  ["find", "Find files"],
  ["ls", "List directory"],
  ["grep", "Search text"],
  ["bash", "Run Bash command"],
  ["powershell", "Run PowerShell command"],
]);
const VALID_IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const FALLBACK_SUMMARY_WORD_LIMIT = 12;

/** Tool catalog entry returned by Pi `pi.getAllTools()`. */
export type ToolCatalogEntry = ToolInfo & {
  readonly label?: string;
  readonly promptSnippet?: string;
};

/** Read-only tool catalog source matching `Pick<ExtensionAPI, "getAllTools">`. */
export interface ToolCatalogSource {
  getAllTools(): readonly ToolCatalogEntry[];
}

/** Options controlling which Pi tools are bridged into code mode. */
export interface CollectBridgedToolsOptions {
  hasUI?: boolean;
  excludeEditWrite?: boolean;
  callableTools?: readonly AgentTool[];
  registeredTools?: readonly AgentTool[];
}

/** Legacy registered-tool source kept for compatibility with direct runner fixtures. */
export type RegisteredToolSource = Pick<ExtensionRunner, "getAllRegisteredTools">;

function fallbackToolSummary(description: string | undefined): string {
  if (!isString(description) || description.length === 0) return "";
  const firstSentence = description.split(/(?<=[.!?])(?:\s|$)/, 1)[0]?.trim() ?? "";
  const words = firstSentence.split(/\s+/).filter(Boolean);
  if (words.length <= FALLBACK_SUMMARY_WORD_LIMIT) return words.join(" ");
  return words.slice(0, FALLBACK_SUMMARY_WORD_LIMIT).join(" ") + "…";
}

/** No-op compatibility shim retained while callers migrate to `pi.getAllTools()`. */
export function installRegisteredToolCapture(): void {}

/** Compatibility shim returning `undefined`; live sessions read tools via `pi.getAllTools()`. */
export function registeredToolRunner(_ctx?: ExtensionContext): RegisteredToolSource | undefined {
  return undefined;
}

/** No-op compatibility shim retained while callers migrate to `pi.getAllTools()`. */
export function resetRegisteredToolCapture(_ctx?: ExtensionContext): void {}

const isToolParameters = compile(
  obj({ properties: opt(map(unknown())), required: opt(arr(str())) }, { open: true }),
).check;

const UsageNodeSchema = obj(
  {
    type: opt(str()),
    const: opt(unknown()),
    enum: opt(arr(unknown())),
    anyOf: opt(arr(unknown())),
    items: opt(unknown()),
    properties: opt(map(unknown())),
    required: opt(arr(str())),
  },
  { open: true },
);
const isUsageNode = compile(UsageNodeSchema).check;
const MAX_USAGE_LITERALS = 8;
const MAX_USAGE_DEPTH = 2;

type UsageNode = Static<typeof UsageNodeSchema>;

function parseUsageNode(candidate: BoundaryValue): UsageNode | undefined {
  return isUsageNode(candidate) ? candidate : undefined;
}

function renderUsageValue(node: UsageNode, depth: number): string | undefined {
  const literals = (branches: readonly BoundaryValue[]): string[] | undefined => {
    const values: string[] = [];
    for (const candidate of branches) {
      const branch = parseUsageNode(candidate);
      if (branch?.const === undefined) return undefined;
      values.push(JSON.stringify(branch.const));
    }
    return values;
  };
  const joinLiterals = (values: string[]): string =>
    values.length > MAX_USAGE_LITERALS
      ? values.slice(0, MAX_USAGE_LITERALS).join("|") + "|…"
      : values.join("|");
  if (node.enum) return joinLiterals(node.enum.map((value) => JSON.stringify(value)));
  if (node.const !== undefined) return JSON.stringify(node.const);
  if (node.anyOf) {
    const flat = literals(node.anyOf);
    if (flat) return joinLiterals(flat);
    if (depth >= MAX_USAGE_DEPTH) return undefined;
    const discriminator = unionDiscriminator(node.anyOf);
    return discriminator ? "{" + discriminator + ", …}" : undefined;
  }
  if (node.type === "array") {
    const item = parseUsageNode(node.items);
    const element = item && depth < MAX_USAGE_DEPTH ? renderUsageValue(item, depth + 1) : undefined;
    return "[" + (element ?? "…") + "]";
  }
  if (node.type === "object" && node.properties && depth < MAX_USAGE_DEPTH) {
    return "{" + usageParams(node.properties, node.required ?? [], depth + 1) + "}";
  }
  return undefined;
}

function unionDiscriminator(branches: readonly BoundaryValue[]): string | undefined {
  const values = new Map<string, string[]>();
  for (const candidate of branches) {
    const branch = parseUsageNode(candidate);
    if (!branch?.properties) return undefined;
    for (const [key, property] of Object.entries(branch.properties)) {
      const literal = parseUsageNode(property);
      if (literal?.const === undefined) continue;
      const seen = values.get(key) ?? [];
      seen.push(JSON.stringify(literal.const));
      values.set(key, seen);
    }
  }
  for (const [key, seen] of values)
    if (seen.length === branches.length) return key + ":" + [...new Set(seen)].join("|");
  return undefined;
}

function usageParams(
  properties: Record<string, BoundaryValue>,
  required: readonly string[],
  depth: number,
): string {
  const requiredNames = new Set(required);
  return Object.entries(properties)
    .map(([name, property]) => {
      const label = requiredNames.has(name) ? name : name + "?";
      const node = parseUsageNode(property);
      const rendered = node ? renderUsageValue(node, depth) : undefined;
      return rendered ? label + ":" + rendered : label;
    })
    .join(", ");
}

/** Return sorted non-hidden tool names from a Pi 1.7.0 tool catalog source. */
export function catalogToolNames(source: ToolCatalogSource | undefined): string[] {
  if (!source) return [];
  return source
    .getAllTools()
    .filter((tool) => tool.exposure !== "hidden")
    .map((tool) => tool.name)
    .sort((left, right) => left.localeCompare(right));
}

/** Return sorted direct-only tool names (non-hidden `model-only` or bridge-excluded tools absent from the cell). */
export function directOnlyToolNames(
  source: ToolCatalogSource | undefined,
  cellToolNames: readonly string[],
): string[] {
  if (!source) return [];
  const inCell = new Set(cellToolNames);
  return source
    .getAllTools()
    .filter(
      (tool) =>
        tool.exposure !== "hidden" &&
        !inCell.has(tool.name) &&
        (tool.exposure === "model-only" || BRIDGE_EXCLUDED_TOOLS.has(tool.name)),
    )
    .map((tool) => tool.name)
    .sort((left, right) => left.localeCompare(right));
}

/** Return sorted non-hidden tool names from either a Pi 1.7.0 catalog or a legacy runner source. */
export function registeredToolNames(
  source: RegisteredToolSource | ToolCatalogSource | undefined = registeredToolRunner(),
): string[] {
  if (!source) return [];
  if ("getAllTools" in source) return catalogToolNames(source);
  return source
    .getAllRegisteredTools()
    .filter(({ definition }) => definition.exposure !== "hidden")
    .map(({ definition }) => definition.name)
    .sort((left, right) => left.localeCompare(right));
}

type UsageDefinition = Pick<ToolDefinition, "name" | "parameters">;

const usageCache = new WeakMap<
  UsageDefinition,
  { parameters: ToolDefinition["parameters"]; usage: string }
>();

/** Format and memoize a compact JavaScript call signature for a bridged tool definition. */
export function bridgedToolUsage(definition: UsageDefinition): string {
  const cached = usageCache.get(definition);
  if (cached && cached.parameters === definition.parameters) return cached.usage;
  const usage = computeBridgedToolUsage(definition);
  usageCache.set(definition, { parameters: definition.parameters, usage });
  return usage;
}

function computeBridgedToolUsage(definition: UsageDefinition): string {
  const access = codeModeToolAccess(definition.name);
  const parameters = isToolParameters(definition.parameters) ? definition.parameters : undefined;
  const names = parameters?.properties ? Object.keys(parameters.properties) : [];
  if (names.length === 0) return "await " + access + "()";
  const params = usageParams(parameters?.properties ?? {}, parameters?.required ?? [], 0);
  return "await " + access + "({" + params + "})";
}

function bridgedToolLabel(
  name: string,
  candidates: readonly (string | undefined)[],
  sourceInfo: ToolInfo["sourceInfo"] | undefined,
): string {
  for (const candidate of candidates) {
    const authored = authoredToolLabel(name, candidate);
    if (authored) return authored;
  }
  const builtin =
    sourceInfo?.source === PI_BUILTIN_SOURCE &&
    sourceInfo.path === `${PI_BUILTIN_PATH_PREFIX}${name}`;
  return (builtin ? PINNED_PI_BUILTIN_LABELS.get(name) : undefined) ?? name;
}

function wrapBridgedDefinition(
  definition: ToolDefinition,
  label: string,
  outputSchema?: BoundaryValue,
): ProgrammaticCodeModeToolDefinition {
  const nested = toNestedTool(
    definition,
    bridgedToolUsage(definition),
    {},
    {
      deferLoading: true,
      dispatch: "session",
    },
  );
  const toolName = definition.name;
  const promptSnippet = definition.promptSnippet?.trim();
  const description = isString(definition.description) ? definition.description : "";
  return {
    ...nested,
    label,
    ...conditionalProperties(outputSchema !== undefined, { outputSchema }),
    summary:
      promptSnippet === undefined || promptSnippet === ""
        ? fallbackToolSummary(description)
        : promptSnippet,
    async invoke(input, context, signal) {
      const cwd = context.cwd;
      try {
        return await nested.invoke(input, context, signal);
      } catch (error) {
        const parsedError = error instanceof Error ? error : new Error(String(error));
        throw await enhanceCodeModeNestedToolError(toolName, input, parsedError, cwd);
      }
    },
  };
}

/** Format the `tools` member expression that reaches a tool inside an exec cell. */
export function codeModeToolAccess(name: string): string {
  return VALID_IDENTIFIER.test(name) ? "tools." + name : "tools[" + JSON.stringify(name) + "]";
}

/** Which registered Pi tools code mode bridges into exec cells. */
export interface BridgeEligibility {
  readonly hasUI: boolean;
  readonly excludeEditWrite: boolean;
}

function isBridgeEligible(info: ToolCatalogEntry, eligibility: BridgeEligibility): boolean {
  return isBridgeableTool(info.name, info.exposure, eligibility);
}

/** Whether code mode bridges a registered Pi tool with this name and exposure into exec cells. */
export function isBridgeableTool(
  name: string,
  exposure: ToolExposure | undefined,
  eligibility: BridgeEligibility,
): boolean {
  if (exposure === "hidden" || exposure === "model-only") return false;
  if (BRIDGE_EXCLUDED_TOOLS.has(name)) return false;
  if (eligibility.excludeEditWrite && EDIT_WRITE_TOOLS.has(name)) return false;
  return eligibility.hasUI || !UI_TOOL_NAMES.has(name);
}

function serializableOutputSchema<T>(schema: T): (T & BoundaryValue) | undefined {
  return isJsonObject(schema) ? schema : undefined;
}

function bridgedOutputSchema(
  info: ToolCatalogEntry,
  backingTool: AgentTool | undefined,
): BoundaryValue | undefined {
  return (
    serializableOutputSchema(info.outputSchema) ??
    serializableOutputSchema(backingTool?.outputSchema)
  );
}

function bridgedToolDefinition(
  info: ToolCatalogEntry,
  callableTool: AgentTool | undefined,
  registeredTool: AgentTool | undefined,
): ToolDefinition {
  const backingTool = callableTool ?? registeredTool;
  const prepareArguments = backingTool?.prepareArguments;
  return {
    name: info.name,
    label: bridgedToolLabel(
      info.name,
      [callableTool?.label, registeredTool?.label, info.label],
      info.sourceInfo,
    ),
    description: isString(info.description) ? info.description : "",
    parameters: info.parameters,
    exposure: info.exposure,
    ...conditionalProperties(info.promptSnippet !== undefined, {
      promptSnippet: info.promptSnippet,
    }),
    ...conditionalProperties(info.promptGuidelines !== undefined, {
      promptGuidelines: info.promptGuidelines,
    }),
    ...conditionalProperties(info.namespace !== undefined, {
      namespace: info.namespace,
    }),
    ...conditionalProperties(prepareArguments !== undefined, {
      prepareArguments,
    }),
    async execute(toolCallId, params, signal, onUpdate) {
      if (backingTool !== undefined) {
        return backingTool.execute(toolCallId, params, signal, onUpdate);
      }
      throw new Error(
        `Code mode tool error [not_available]: ${info.name} is not callable in this session.`,
      );
    },
  };
}

/** Bridge eligible Pi 1.7.0 tools from `pi.getAllTools()` into code mode. */
export function collectBridgedToolsFromPi(
  pi: ToolCatalogSource | undefined,
  options: CollectBridgedToolsOptions = {},
): ProgrammaticCodeModeToolDefinition[] {
  if (!pi) return [];
  const eligibility: BridgeEligibility = {
    hasUI: options.hasUI ?? true,
    excludeEditWrite: options.excludeEditWrite ?? true,
  };
  const callableByName = new Map((options.callableTools ?? []).map((tool) => [tool.name, tool]));
  const registeredByName = new Map(
    (options.registeredTools ?? []).map((tool) => [tool.name, tool]),
  );
  const bridged: ProgrammaticCodeModeToolDefinition[] = [];
  for (const info of pi.getAllTools()) {
    if (!isBridgeEligible(info, eligibility)) continue;
    const callableTool = callableByName.get(info.name);
    const registeredTool = registeredByName.get(info.name);
    const outputSchema = bridgedOutputSchema(info, callableTool ?? registeredTool);
    const definition = bridgedToolDefinition(info, callableTool, registeredTool);
    bridged.push(wrapBridgedDefinition(definition, definition.label, outputSchema));
  }
  return bridged;
}

/** Bridge eligible tools from a legacy registered-tool runner fixture. */
export function collectBridgedTools(
  runner: RegisteredToolSource | undefined = registeredToolRunner(),
  hasUI = true,
  options: { excludeEditWrite?: boolean } = {},
): ProgrammaticCodeModeToolDefinition[] {
  if (!runner) return [];
  const excludeEditWrite = options.excludeEditWrite === true;
  const bridged: ProgrammaticCodeModeToolDefinition[] = [];
  for (const registered of runner.getAllRegisteredTools()) {
    const definition = registered.definition;
    if (definition.exposure === "hidden" || definition.exposure === "model-only") continue;
    if (BRIDGE_EXCLUDED_TOOLS.has(definition.name)) continue;
    if (excludeEditWrite && EDIT_WRITE_TOOLS.has(definition.name)) continue;
    if (!hasUI && UI_TOOL_NAMES.has(definition.name)) continue;
    const label = bridgedToolLabel(definition.name, [definition.label], registered.sourceInfo);
    bridged.push(
      wrapBridgedDefinition(definition, label, serializableOutputSchema(definition.outputSchema)),
    );
  }
  return bridged;
}
