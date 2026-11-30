import type { AssistantMessage } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  MessageEndEvent,
  MessageEndEventResult,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { isMistralTarget, type MistralModelRef } from "@choco-pi/shared/mistral-model";
import { hintMistralToolResult, normalizeMistralOverflow } from "./lib/mistral-compat.ts";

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
