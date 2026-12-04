import { isJsonObject } from "@choco-pi/code-mode/runtime-values";
import type { Tool } from "@earendil-works/pi-ai";
import {
  getJsonSchemaToolParameters,
  resolveGrammarConstrainedSampling,
  resolveJsonSchemaStrictSampling,
  type GrammarConstrainedSampling,
} from "../constrained-sampling.ts";
import type {
  ResponsesFunctionTool,
  ResponsesGrammarTool,
  ResponsesTool,
} from "./request-protocol.ts";

export interface ConvertResponsesToolsOptions {
  strict?: boolean | null | undefined;
  supportsStrictMode?: boolean | undefined;
  supportsOpenAIGrammarTools?: boolean | undefined;
  deferLoading?: boolean | undefined;
}

interface ToolConversionSettings {
  defaultStrict: boolean | null;
  supportsStrictMode: boolean;
  supportsOpenAIGrammarTools: boolean;
  deferLoading: boolean;
}

function toolConversionSettings(
  options: ConvertResponsesToolsOptions | undefined,
): ToolConversionSettings {
  return {
    defaultStrict: options?.strict === undefined ? false : options.strict,
    supportsStrictMode: options?.supportsStrictMode ?? true,
    supportsOpenAIGrammarTools: options?.supportsOpenAIGrammarTools ?? false,
    deferLoading: options?.deferLoading === true,
  };
}

function convertGrammarTool(
  tool: Tool,
  grammar: GrammarConstrainedSampling,
  settings: ToolConversionSettings,
): ResponsesGrammarTool {
  const grammarTool: ResponsesGrammarTool = {
    type: "custom",
    name: tool.name,
    description: tool.description,
    format: { type: "grammar", syntax: grammar.format, definition: grammar.definition },
  };
  if (settings.deferLoading) grammarTool.defer_loading = true;
  return grammarTool;
}

function convertFunctionTool(tool: Tool, settings: ToolConversionSettings): ResponsesFunctionTool {
  const strict =
    resolveJsonSchemaStrictSampling(tool, settings.supportsStrictMode) ?? settings.defaultStrict;
  const parameters = getJsonSchemaToolParameters(tool, strict === true);
  if (!isJsonObject(parameters)) {
    throw new Error(`Tool "${tool.name}" parameters must be a JSON schema object.`);
  }
  const functionTool: ResponsesFunctionTool = {
    type: "function",
    name: tool.name,
    description: tool.description,
    parameters,
  };
  if (settings.deferLoading) functionTool.defer_loading = true;
  if (settings.supportsStrictMode) functionTool.strict = strict;
  return functionTool;
}

function convertResponsesTool(tool: Tool, settings: ToolConversionSettings): ResponsesTool {
  const grammar = resolveGrammarConstrainedSampling(tool, settings.supportsOpenAIGrammarTools);
  return grammar
    ? convertGrammarTool(tool, grammar, settings)
    : convertFunctionTool(tool, settings);
}

export function convertResponsesTools(
  tools: readonly Tool[],
  options?: ConvertResponsesToolsOptions,
): ResponsesTool[] {
  const settings = toolConversionSettings(options);
  return tools.map((tool) => convertResponsesTool(tool, settings));
}
