import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type {
  BeforeAgentStartEventResult,
  ExtensionFactory,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { isString } from "../value-guards.ts";

const SUBAGENT_RUNTIME_CONTEXT_CUSTOM_TYPE = "subagent-runtime-context";
const SUBAGENT_RUNTIME_CONTEXT_MARKER = "<subagent_runtime_context>";

export interface RuntimeContextReanchorEvent {
  readonly type?: string;
}

export interface RuntimeContextReanchorContext {
  readonly sessionManager: {
    getBranch(): readonly SessionEntry[];
  };
}

export interface RuntimeContextReanchorExtensionRegistrar {
  on(
    event: "before_agent_start",
    handler: (
      event: RuntimeContextReanchorEvent,
      ctx: RuntimeContextReanchorContext,
    ) => BeforeAgentStartEventResult | undefined,
  ): void;
}

type MessageContent = string | readonly (TextContent | ImageContent)[];

function contentContainsMarker(content: MessageContent, marker: string): boolean {
  if (isString(content)) return content.includes(marker);
  for (const part of content) {
    if (part.type === "text" && part.text.includes(marker)) {
      return true;
    }
  }
  return false;
}

function entryHasRuntimeContext(entry: SessionEntry): boolean {
  if (entry.type === "custom_message") {
    return (
      entry.customType === SUBAGENT_RUNTIME_CONTEXT_CUSTOM_TYPE ||
      contentContainsMarker(entry.content, SUBAGENT_RUNTIME_CONTEXT_MARKER)
    );
  }
  if (entry.type === "message" && entry.message.role === "user") {
    return contentContainsMarker(entry.message.content, SUBAGENT_RUNTIME_CONTEXT_MARKER);
  }
  return false;
}

export function registerSubagentRuntimeContextReanchorExtension(
  pi: RuntimeContextReanchorExtensionRegistrar,
  runtimeContext: string,
): void {
  pi.on("before_agent_start", (_event, ctx) => {
    const branch = ctx.sessionManager.getBranch();
    let latestCompactionIndex = -1;
    for (let i = branch.length - 1; i >= 0; i -= 1) {
      const entry = branch[i];
      if (entry?.type === "compaction" || entry?.type === "branch_summary") {
        latestCompactionIndex = i;
        break;
      }
    }
    if (latestCompactionIndex === -1) return undefined;
    for (let i = latestCompactionIndex + 1; i < branch.length; i += 1) {
      const entry = branch[i];
      if (entry !== undefined && entryHasRuntimeContext(entry)) {
        return undefined;
      }
    }
    return {
      message: {
        customType: SUBAGENT_RUNTIME_CONTEXT_CUSTOM_TYPE,
        content: runtimeContext,
        display: false,
      },
    };
  });
}

export function createSubagentRuntimeContextReanchorExtension(
  runtimeContext: string,
): ExtensionFactory {
  return (pi) => {
    registerSubagentRuntimeContextReanchorExtension(pi, runtimeContext);
  };
}
