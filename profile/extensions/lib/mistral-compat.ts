import {
  isContextOverflow,
  type AssistantMessage,
  type ToolResultMessage,
} from "@earendil-works/pi-ai";
import { isMistralTarget } from "@choco-pi/shared/mistral-model";
import { isString } from "@choco-pi/shared/runtime-values";

/** Mistral's current overflow error: HTTP 400 `invalid_request_prompt_too_long`, `Prompt N > M maximum context length`. */
export const MISTRAL_OVERFLOW_PATTERN =
  /invalid_request_prompt_too_long|\bprompt \d+ > \d+ maximum context length/i;

/** Prefix matched by pi-ai's generic `/context[_ ]length[_ ]exceeded/i` overflow pattern. */
export const OVERFLOW_PREFIX = "context_length_exceeded: ";

const MAX_LISTED_TOOLS = 12;
const UNAWAITED_TOOL_CALL = /^[ \t]*tools\.([A-Za-z_$][\w$]*)[ \t]*\(/m;

/**
 * Rewrite an evaluated Mistral model's overflow error so Pi's overflow detection recognizes it.
 * Returns undefined for every other message, including errors pi-ai already classifies.
 */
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

/** Inputs for {@link hintMistralToolResult}; the caller has already gated the session model. */
export interface ToolHintContext {
  readonly activeTools: readonly string[];
  /** Newest assistant message on the branch, which issued the tool call. */
  readonly producer: AssistantMessage | undefined;
}

/**
 * Append a corrective hint to a tool result an evaluated Mistral model caused by misusing Code Mode.
 * Returns undefined unless Code Mode is active and the issuing assistant message is a target model.
 */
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
  const unawaited = UNAWAITED_TOOL_CALL.exec(code);
  if (!unawaited) return undefined;
  return withHint(
    message,
    text,
    "[hint] This cell emitted nothing. A tools.* call without await is discarded; use `text(JSON.stringify(await tools." +
      unawaited[1] +
      "(...)))`.",
  );
}
