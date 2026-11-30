import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import type {
  ContextEvent,
  ContextEventResult,
  ExtensionAPI,
  MessageEndEvent,
  MessageEndEventResult,
} from "@earendil-works/pi-coding-agent";
import { isMistralTarget, type MistralModelRef } from "@choco-pi/shared/mistral-model";
import { hintMistralToolResult, normalizeMistralOverflow } from "./lib/mistral-compat.ts";

export function handleMistralMessageEnd(event: MessageEndEvent): MessageEndEventResult | undefined {
  const message = event.message;
  if (message.role !== "assistant") return undefined;
  const normalized = normalizeMistralOverflow(message);
  return normalized ? { message: normalized } : undefined;
}

function isHintCandidate(message: ToolResultMessage): boolean {
  const [only, ...rest] = message.content;
  if (rest.length > 0 || only?.type !== "text") return false;
  return (
    only.text === "Script completed" || only.text === "Tool " + message.toolName + " not found"
  );
}

function producerOf(
  messages: readonly AgentMessage[],
  index: number,
  toolCallId: string,
): AssistantMessage | undefined {
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const message = messages[cursor];
    if (
      message?.role === "assistant" &&
      message.content.some((block) => block.type === "toolCall" && block.id === toolCallId)
    ) {
      return message;
    }
  }
  return undefined;
}

export function createMistralContextHandler(getActiveTools: () => readonly string[]) {
  return (
    event: ContextEvent,
    ctx: { readonly model: MistralModelRef | undefined },
  ): ContextEventResult | undefined => {
    if (!isMistralTarget(ctx.model, "tool_hints")) return undefined;
    const activeTools = getActiveTools();
    let changed = false;
    const messages = event.messages.map((message, index) => {
      if (message.role !== "toolResult" || !isHintCandidate(message)) return message;
      const producer = producerOf(event.messages, index, message.toolCallId);
      const hinted = hintMistralToolResult(message, { activeTools, producer });
      if (!hinted) return message;
      changed = true;
      return hinted;
    });
    return changed ? { messages } : undefined;
  };
}

export default function mistralCompat(pi: ExtensionAPI): void {
  pi.on("message_end", handleMistralMessageEnd);
  pi.on(
    "context",
    createMistralContextHandler(() => pi.getActiveTools()),
  );
}
