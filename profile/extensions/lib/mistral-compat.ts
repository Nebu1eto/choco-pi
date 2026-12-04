import {
  isContextOverflow,
  type AssistantMessage,
  type ToolResultMessage,
  type UserMessage,
} from "@earendil-works/pi-ai";
import { isMistralTarget } from "@choco-pi/shared/mistral-model";
import { isString } from "@choco-pi/shared/runtime-values";

export const MISTRAL_OVERFLOW_PATTERN =
  /invalid_request_prompt_too_long|\bprompt \d+ > \d+ maximum context length/i;

export const OVERFLOW_PREFIX = "context_length_exceeded: ";

const MAX_LISTED_TOOLS = 12;
const UNAWAITED_TOOL_CALL = /(?:^|[;{}])\s*tools\.([A-Za-z_$][\w$]*)\s*\(/;
const LITERALS_AND_COMMENTS =
  /'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;

export const SUBAGENT_TURN_LIMIT_STEER =
  "You have reached your turn limit. Wrap up immediately — provide your final answer now.";
const NO_MORE_TOOLS = "Do not call more tools.";

export function normalizeMistralOverflow(message: AssistantMessage): AssistantMessage | undefined {
  if (message.stopReason !== "error") return undefined;
  if (!isMistralTarget({ provider: message.provider, id: message.model }, "overflow"))
    return undefined;
  const errorMessage = message.errorMessage;
  if (!errorMessage || !MISTRAL_OVERFLOW_PATTERN.test(errorMessage)) return undefined;
  if (isContextOverflow(message)) return undefined;
  return { ...message, errorMessage: OVERFLOW_PREFIX + errorMessage };
}

function singleText(message: ToolResultMessage): string | undefined {
  const [only, ...rest] = message.content;
  return rest.length === 0 && only?.type === "text" ? only.text : undefined;
}

function withHint(message: ToolResultMessage, text: string, hint: string): ToolResultMessage {
  return { ...message, content: [{ type: "text", text: text + "\n" + hint }] };
}

function missingToolHint(name: string, activeTools: readonly string[]): string {
  if (name.startsWith("tools.")) {
    return (
      "[hint] Names under tools. are not direct tools; call them inside an exec cell as `await " +
      name +
      "(...)`."
    );
  }
  const direct = [...activeTools].sort().slice(0, MAX_LISTED_TOOLS).join(", ");
  return (
    "[hint] " +
    name +
    " is not a direct tool. If the exec tool catalog lists it, call it inside exec as `await tools." +
    name +
    "({...})`; otherwise it does not exist. Direct tools: " +
    direct +
    "."
  );
}

export interface ToolHintContext {
  readonly activeTools: readonly string[];
  readonly producer: AssistantMessage | undefined;
}

export function hintMistralToolResult(
  message: ToolResultMessage,
  context: ToolHintContext,
): ToolResultMessage | undefined {
  const { producer, activeTools } = context;
  if (!producer || !activeTools.includes("exec")) return undefined;
  if (!isMistralTarget({ provider: producer.provider, id: producer.model }, "tool_hints"))
    return undefined;
  const call = producer.content.find(
    (block) => block.type === "toolCall" && block.id === message.toolCallId,
  );
  if (call?.type !== "toolCall") return undefined;
  const text = singleText(message);
  if (text === undefined) return undefined;
  if (message.isError) {
    if (text !== "Tool " + message.toolName + " not found") return undefined;
    if (activeTools.includes(message.toolName)) return undefined;
    return withHint(message, text, missingToolHint(message.toolName, activeTools));
  }
  if (message.toolName !== "exec" || text !== "Script completed") return undefined;
  const code = call.arguments.code;
  if (!isString(code)) return undefined;
  const unawaited = UNAWAITED_TOOL_CALL.exec(code.replace(LITERALS_AND_COMMENTS, "0"));
  if (!unawaited) return undefined;
  return withHint(
    message,
    text,
    "[hint] This cell emitted nothing. A tools.* call without await is discarded; use `text(JSON.stringify(await tools." +
      unawaited[1] +
      "(...)))`.",
  );
}

function soleText(content: UserMessage["content"]): string | undefined {
  if (isString(content)) return content;
  return content.length === 1 && content[0]?.type === "text" ? content[0].text : undefined;
}

export function extendMistralSteer(
  message: UserMessage,
  limitTurn: AssistantMessage | undefined,
): UserMessage | undefined {
  if (!limitTurn) return undefined;
  if (!isMistralTarget({ provider: limitTurn.provider, id: limitTurn.model }, "turn_limit"))
    return undefined;
  const text = soleText(message.content);
  if (text !== SUBAGENT_TURN_LIMIT_STEER) return undefined;
  return { ...message, content: [{ type: "text", text: text + "\n" + NO_MORE_TOOLS }] };
}
