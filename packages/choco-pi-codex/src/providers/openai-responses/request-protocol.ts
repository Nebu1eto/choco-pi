import type { JsonObject } from "@choco-pi/code-mode/runtime-values";
import type { ProtocolValue } from "../openai-codex/types.ts";
import type { ImageDetail, ImageGenerationCallItem, WebSearchCallItem } from "./native-items.ts";
import type { TextSignaturePhase } from "./signatures.ts";
import type { SyntheticToolOutput } from "./tool-history.ts";

export interface ResponsesFunctionTool {
  type: "function";
  name: string;
  description: string;
  parameters: JsonObject;
  defer_loading?: true | undefined;
  strict?: boolean | null | undefined;
}

export interface ResponsesGrammarTool {
  type: "custom";
  name: string;
  description: string;
  format: { type: "grammar"; syntax: "lark" | "regex"; definition: string };
  defer_loading?: true | undefined;
}

export type ResponsesTool = ResponsesFunctionTool | ResponsesGrammarTool;

export interface ResponsesInputText {
  type: "input_text";
  text: string;
}

export interface ResponsesInputImage {
  type: "input_image";
  detail: ImageDetail;
  image_url: string;
}

export interface ResponsesEncryptedContent {
  type: "encrypted_content";
  encrypted_content: string;
}

export interface ResponsesInstructionMessage {
  role: "developer" | "system";
  content: string;
}

export interface ResponsesUserMessage {
  role: "user";
  content: (ResponsesInputText | ResponsesInputImage)[];
}

export interface ResponsesAdditionalToolsItem {
  type: "additional_tools";
  role: "developer";
  tools: ResponsesTool[];
}

export interface ResponsesToolSearchCallItem {
  type: "tool_search_call";
  call_id: string;
  execution: "client";
  status: "completed";
  arguments: { query: string; limit: number };
}

export interface ResponsesToolSearchOutputItem {
  type: "tool_search_output";
  call_id: string;
  execution: "client";
  status: "completed";
  tools: ResponsesTool[];
}

export interface ResponsesAssistantMessageItem {
  type: "message";
  role: "assistant";
  content: { type: "output_text"; text: string; annotations: [] }[];
  status: "completed";
  id: string;
  phase?: TextSignaturePhase | undefined;
}

export interface ResponsesFunctionCallItem {
  type: "function_call";
  call_id: string;
  name: string;
  arguments: string;
  id?: string | undefined;
  namespace?: string | undefined;
}

export interface ResponsesCustomToolCallItem {
  type: "custom_tool_call";
  call_id: string;
  name: string;
  input: string;
  id?: string | undefined;
  namespace?: string | undefined;
}

export type ResponsesToolOutput =
  | string
  | ResponsesEncryptedContent[]
  | (ResponsesInputText | ResponsesInputImage)[];

export interface ResponsesToolOutputItem {
  type: "function_call_output" | "custom_tool_call_output";
  call_id: string;
  output: ResponsesToolOutput;
}

export type ResponsesReplayedReasoningItem = ProtocolValue;

export type ResponsesInputItem =
  | ResponsesInstructionMessage
  | ResponsesUserMessage
  | ResponsesAdditionalToolsItem
  | ResponsesToolSearchCallItem
  | ResponsesToolSearchOutputItem
  | ResponsesAssistantMessageItem
  | ResponsesFunctionCallItem
  | ResponsesCustomToolCallItem
  | ResponsesToolOutputItem
  | ImageGenerationCallItem
  | WebSearchCallItem
  | ResponsesReplayedReasoningItem
  | SyntheticToolOutput;

export function sanitizeSurrogates(text: string): string {
  return text.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    "",
  );
}
