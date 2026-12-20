import { activeAgentName } from "./agent-preferences.ts";
import { isRuntimeArray, isRuntimeRecord, isString, type RuntimeValue } from "./runtime-values.ts";

const DEFAULT_SILENT_TURN_THRESHOLD = 5;
const CONCISE_SILENT_TURN_THRESHOLD = 7;
const SUBAGENT_CONTEXT_MARKER = "<sub_agent_context>";

export function thresholdForAgentStyle(styleName: string | undefined): number {
  return styleName === "concise" ? CONCISE_SILENT_TURN_THRESHOLD : DEFAULT_SILENT_TURN_THRESHOLD;
}

export function renderStatusCadenceNudge(
  styleName: string | undefined,
  silentTurns: number,
): string {
  if (styleName === "concise") {
    return `[status-cadence: ${silentTurns} silent tool turns. If more work remains, include a one-line status update alongside your next tool call instead of stopping.]`;
  }
  return `[status-cadence: ${silentTurns} silent tool turns. If more work remains, include a 2-3 sentence status update (done/found, next, blockers) alongside your next tool call instead of stopping.]`;
}

export function isSubagentSystemPrompt(systemPrompt: string): boolean {
  return (
    activeAgentName(systemPrompt) !== undefined ||
    systemPrompt.includes(SUBAGENT_CONTEXT_MARKER) ||
    process.env.PI_SUBAGENT_CHILD === "1"
  );
}

interface AssistantTurnSignal {
  hasVisibleText: boolean;
  toolCallIds: string[];
}

function extractAssistantTurnSignal(content: readonly RuntimeValue[]): AssistantTurnSignal {
  let hasVisibleText = false;
  const toolCallIds: string[] = [];
  for (const part of content) {
    if (!isRuntimeRecord(part)) continue;
    if (part.type === "text" && isString(part.text) && part.text.trim().length > 0) {
      hasVisibleText = true;
    } else if (part.type === "toolCall" && isString(part.id) && part.id.length > 0) {
      toolCallIds.push(part.id);
    }
  }
  return { hasVisibleText, toolCallIds };
}

export class StatusCadenceTracker {
  private enabled = false;
  private styleName: string | undefined;
  private silentToolTurns = 0;
  private pendingToolCallIds = new Set<string>();
  private nudgeDue = false;
  private nudgeTurns = 0;

  reset(): void {
    this.silentToolTurns = 0;
    this.pendingToolCallIds.clear();
    this.nudgeDue = false;
    this.nudgeTurns = 0;
  }

  beginAgentRun(options: { styleName: string | undefined; isSubagent: boolean }): void {
    this.reset();
    this.enabled = !options.isSubagent;
    this.styleName = options.styleName;
  }

  setStyle(styleName: string | undefined): void {
    this.styleName = styleName;
  }

  observeMessageEnd(message: RuntimeValue): void {
    if (!this.enabled || !isRuntimeRecord(message)) return;
    if (message.role !== "assistant") return;
    if (message.stopReason === "error" || message.stopReason === "aborted") return;

    const content = message.content;
    if (!isRuntimeArray(content)) {
      this.reset();
      return;
    }

    const { hasVisibleText, toolCallIds } = extractAssistantTurnSignal(content);
    if (hasVisibleText || toolCallIds.length === 0) {
      this.reset();
      return;
    }

    this.silentToolTurns += 1;
    this.pendingToolCallIds = new Set(toolCallIds);
    if (this.silentToolTurns >= thresholdForAgentStyle(this.styleName)) {
      this.nudgeDue = true;
      this.nudgeTurns = this.silentToolTurns;
    }
  }

  takeToolResultNudge(event: {
    toolCallId: string;
    parentToolCallId?: string;
  }): string | undefined {
    if (!this.enabled || event.parentToolCallId !== undefined) return undefined;
    if (this.pendingToolCallIds.size > 0) {
      this.pendingToolCallIds.delete(event.toolCallId);
    }
    if (!this.nudgeDue || this.pendingToolCallIds.size > 0) return undefined;
    const nudge = renderStatusCadenceNudge(this.styleName, this.nudgeTurns);
    this.reset();
    return nudge;
  }
}
