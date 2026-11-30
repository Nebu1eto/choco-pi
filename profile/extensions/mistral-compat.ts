import type { AssistantMessage } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  MessageEndEvent,
  MessageEndEventResult,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { isMistralTarget, type MistralModelRef } from "@choco-pi/shared/mistral-model";
import { hintMistralToolResult, normalizeMistralOverflow } from "./lib/mistral-compat.ts";

/** The part of the extension context the handler reads; Pi's `ExtensionContext` satisfies it. */
export interface MistralCompatContext {
  readonly model: MistralModelRef | undefined;
  readonly sessionManager: { getBranch(): readonly SessionEntry[] };
}

function newestAssistant(entries: readonly SessionEntry[]): AssistantMessage | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry?.type === "message" && entry.message.role === "assistant") return entry.message;
  }
  return undefined;
}

/**
 * Build the `message_end` handler for the evaluated Mistral models only (see @choco-pi/shared/mistral-model).
 * Every other provider and model returns before any work, so their messages are never replaced.
 */
export function createMistralCompatHandler(getActiveTools: () => readonly string[]) {
  return (event: MessageEndEvent, ctx: MistralCompatContext): MessageEndEventResult | undefined => {
    const message = event.message;
    if (message.role === "assistant") {
      const normalized = normalizeMistralOverflow(message);
      return normalized ? { message: normalized } : undefined;
    }
    if (message.role !== "toolResult") return undefined;
    if (!isMistralTarget(ctx.model, "tool_hints")) return undefined;
    const hinted = hintMistralToolResult(message, {
      activeTools: getActiveTools(),
      producer: newestAssistant(ctx.sessionManager.getBranch()),
    });
    return hinted ? { message: hinted } : undefined;
  };
}

export default function mistralCompat(pi: ExtensionAPI): void {
  pi.on(
    "message_end",
    createMistralCompatHandler(() => pi.getActiveTools()),
  );
}
