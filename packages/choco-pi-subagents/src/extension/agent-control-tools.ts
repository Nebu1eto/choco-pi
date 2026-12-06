import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { hostParams } from "../schema-bridge.ts";
import { obj, str, bool, oneOf, opt, arr } from "@earendil-works/pi-schema";
import {
  SUBAGENT_TREE_TOOL_NAME,
  buildSubagentTree,
  formatDormantSection,
  SUBAGENT_STATUS_TOOL_NAME,
  buildSubagentStatusBatch,
} from "../subagent-tree.ts";
import { SUBAGENT_TOOL_NAMES } from "../runner/subagent-tool-names.ts";
import { getAgentConversation } from "../runner/result-collection.ts";
import { delegationRenderers, buildRecordDetails } from "../delegation-render.ts";
import {
  claimSubagentResultRead,
  formatResultReadRefusal,
  waitForSubagentResult,
  formatResultReadGenerationChanged,
  releaseActiveResultRead,
  formatResultReadTimeout,
  TERMINAL_RESULT_RETRIEVAL_GUIDANCE,
  type ResultReadClaim,
} from "../result-read.ts";
import { getDisplayName, formatDuration } from "../ui/agent-widget.ts";
import { getSessionContextPercent } from "../usage.ts";
import { getStatusNote, partialOutputSuffix } from "../status-note.ts";
import { formatResetAt } from "../usage-limit-seam.ts";
import { type AgentRecord, isRunningStatus } from "../types.ts";
import { resolveStopOutcome } from "../stop-subagent.ts";
import { errorResult, textResult, formatLifetimeTokens } from "./helpers.ts";
import type { SubagentsRuntime } from "./runtime.ts";
import { promiseFrom } from "../promise-from.ts";
import { nonEmptyText } from "../non-empty-text.ts";

function appendSection(text: string, section: string | undefined): string {
  if (section === undefined) return text;
  const live = text.endsWith("\nNo agents.")
    ? `${text.slice(0, -"No agents.".length)}No live agents.`
    : text;
  return `${live}\n\n${section}`;
}

type RefusedClaim = Extract<
  ResultReadClaim,
  { kind: "active-refused" | "terminal-refused" | "terminal-pending" }
>;
type ToolTextResult = ReturnType<typeof textResult> | ReturnType<typeof errorResult>;
type WaitOutcome = "settled" | "timed-out";
type ReadAttempt =
  | { kind: "read"; claim: ResultReadClaim; waitOutcome: WaitOutcome }
  | { kind: "early"; result: ToolTextResult };

interface ResultParams {
  agent_id: string;
  wait?: boolean;
  verbose?: boolean;
}

function featureToggleReport(
  feature: "Fast mode" | "Daybreak",
  updated: AgentRecord,
  enabled: boolean,
  unavailable: string | undefined,
): string {
  const notApplied = feature === "Fast mode" ? "but not applied" : "but unavailable";
  const revision =
    feature === "Fast mode" ? (updated.fastModeRevision ?? 0) : (updated.daybreakRevision ?? 0);
  const head =
    unavailable === undefined
      ? `${feature} ${enabled ? "enabled" : "disabled"} for ${updated.id}. `
      : `${feature} requested for ${updated.id} ${notApplied}: ${unavailable}. `;
  return (
    head +
    `Generation: ${updated.resultGeneration ?? 1}. Revision: ${revision}. ` +
    `Status: ${updated.status}.`
  );
}

function fastModeTool(rt: SubagentsRuntime) {
  return defineTool({
    name: "set_subagent_fast_mode",
    label: "Set subagent fast mode",
    description:
      "Enable or disable fast mode for a running or queued descendant. Applies deterministically to the accepted generation.",
    promptSnippet: "Change a descendant subagent's fast-mode request",
    parameters: hostParams(obj({ agent_id: str(), enabled: bool() })),
    execute: (_toolCallId, params) =>
      promiseFrom(() => {
        const record = rt.registry.resolveAgentRef(params.agent_id);
        if (!record) return errorResult(`Agent not found: "${params.agent_id}".`);
        const updated = rt.core.manager.setFastMode(record.id, params.enabled);
        if (!updated) {
          return errorResult(`Agent "${params.agent_id}" is no longer retained.`);
        }
        const unavailable = params.enabled
          ? rt.core.manager.featureUnavailableReason(updated.id, "fast")
          : undefined;
        return textResult(featureToggleReport("Fast mode", updated, params.enabled, unavailable));
      }),
  });
}

function daybreakTool(rt: SubagentsRuntime) {
  return defineTool({
    name: "set_subagent_daybreak",
    label: "Set subagent Daybreak",
    description:
      "Enable or disable Daybreak for a running or queued descendant. Entitlement is checked separately.",
    promptSnippet: "Change a descendant subagent's Daybreak request",
    parameters: hostParams(obj({ agent_id: str(), enabled: bool() })),
    execute: (_toolCallId, params) =>
      promiseFrom(() => {
        const record = rt.registry.resolveAgentRef(params.agent_id);
        if (!record) return errorResult(`Agent not found: "${params.agent_id}".`);
        const updated = rt.core.manager.setDaybreak(record.id, params.enabled);
        if (!updated) return errorResult(`Agent "${params.agent_id}" is no longer retained.`);
        const unavailable = params.enabled
          ? rt.core.manager.featureUnavailableReason(updated.id, "daybreak")
          : undefined;
        return textResult(featureToggleReport("Daybreak", updated, params.enabled, unavailable));
      }),
  });
}

const TreeStatusFilterSchema = oneOf(["all", "active", "terminal"], {
  description: "Which records to list. Default: all.",
});

function subagentTreeTool(rt: SubagentsRuntime) {
  return defineTool({
    name: SUBAGENT_TREE_TOOL_NAME,
    label: "List subagent tree",
    description:
      "List every subagent record, nested descendants included, as a read-only tree. Never consumes results.",
    promptSnippet: "Inspect the full subagent tree, including nested descendants",
    parameters: hostParams(
      obj({
        status: opt(TreeStatusFilterSchema),
        root: opt(str({ description: "Agent ID, handle, or name whose subtree to list." })),
      }),
    ),
    execute: (_toolCallId, params) =>
      promiseFrom(() => {
        const view = buildSubagentTree(rt.core.manager.listAgents(), {
          status: params.status,
          root: params.root,
        });
        if (view.kind === "unknown-root") {
          return {
            content: [{ type: "text" as const, text: `Agent not found: "${view.ref}".` }],
            details: { agents: [] },
            isError: true,
          };
        }
        const text =
          params.root === undefined
            ? appendSection(
                view.text,
                formatDormantSection(rt.core.manager.listDormant(), params.status ?? "all"),
              )
            : view.text;
        return {
          content: [{ type: "text" as const, text }],
          details: { agents: view.entries },
        };
      }),
  });
}

function subagentStatusTool(rt: SubagentsRuntime) {
  return defineTool({
    name: SUBAGENT_STATUS_TOOL_NAME,
    label: "Get subagent status",
    description:
      "Read status lines for subagents (nested included) without their results. Never consumes results.",
    promptSnippet: "Read status lines for subagents without consuming results",
    parameters: hostParams(
      obj({
        ids: arr(str({ description: "Agent ID, handle, or assigned name." }), {
          minItems: 1,
        }),
      }),
    ),
    execute: (_toolCallId, params) =>
      promiseFrom(() => {
        const batch = buildSubagentStatusBatch(rt.core.manager.listAgents(), params.ids);
        return {
          content: [{ type: "text" as const, text: batch.text }],
          details: { agents: batch.entries, unknown: batch.unknown },
        };
      }),
  });
}

function isRefusedClaim(claim: ResultReadClaim): claim is RefusedClaim {
  return (
    claim.kind === "active-refused" ||
    claim.kind === "terminal-refused" ||
    claim.kind === "terminal-pending"
  );
}

function mayReclaimAfterWait(record: AgentRecord, waitOutcome: WaitOutcome): boolean {
  if (waitOutcome !== "timed-out") return true;
  return (
    !isRunningStatus(record.status) &&
    record.status !== "queued" &&
    record.status !== "waiting_for_reset"
  );
}

async function waitForActiveRead(
  record: AgentRecord,
  signal: AbortSignal | undefined,
  claim: Extract<ResultReadClaim, { kind: "active" }>,
): Promise<ReadAttempt> {
  const generation = claim.generation;
  try {
    const waitOutcome = await waitForSubagentResult(record, signal);
    if (record.resultGeneration !== generation) {
      return {
        kind: "early",
        result: errorResult(formatResultReadGenerationChanged(record, generation)),
      };
    }
    if (!mayReclaimAfterWait(record, waitOutcome)) return { kind: "read", claim, waitOutcome };
    const reclaimed = claimSubagentResultRead(record, signal);
    if (isRefusedClaim(reclaimed)) {
      return { kind: "early", result: errorResult(formatResultReadRefusal(record, reclaimed)) };
    }
    return { kind: "read", claim: reclaimed, waitOutcome };
  } catch (error) {
    releaseActiveResultRead(record, generation);
    if (signal?.aborted) {
      return {
        kind: "early",
        result: textResult(
          "Result wait cancelled. The agent continues and its result remains unconsumed.",
        ),
      };
    }
    throw error;
  }
}

async function claimResultRead(
  record: AgentRecord,
  signal: AbortSignal | undefined,
  wait: boolean | undefined,
): Promise<ReadAttempt> {
  const claim = claimSubagentResultRead(record, signal);
  if (isRefusedClaim(claim)) {
    return { kind: "early", result: errorResult(formatResultReadRefusal(record, claim)) };
  }
  if (claim.kind !== "active" || !wait) return { kind: "read", claim, waitOutcome: "settled" };
  return waitForActiveRead(record, signal, claim);
}

function resultStats(record: AgentRecord): string {
  const tokens = formatLifetimeTokens(record);
  const contextPercent = getSessionContextPercent(record.session);
  const statsParts = [`Tool uses: ${record.toolUses}`];
  if (tokens) statsParts.push(tokens);
  if (contextPercent !== null) statsParts.push(`Context: ${Math.round(contextPercent)}%`);
  if (record.compactionCount) statsParts.push(`Compactions: ${record.compactionCount}`);
  statsParts.push(`Duration: ${formatDuration(record.startedAt, record.completedAt)}`);
  return statsParts.join(" | ");
}

function resultHeader(record: AgentRecord): string {
  const header =
    `Agent: ${record.id}\n` +
    `Type: ${getDisplayName(record.type)} | Status: ${record.status}${getStatusNote(record.status)} | ${resultStats(record)}\n` +
    `Fast mode: ${record.fastModeRequested ? "requested" : "standard"} (revision ${record.fastModeRevision ?? 0})\n` +
    `Daybreak: ${record.daybreakRequested ? "requested" : "off"} (revision ${record.daybreakRevision ?? 0})\n` +
    `Description: ${record.description}\n\n`;
  const cancellation = record.cancellation;
  if (!cancellation || cancellation.generation !== record.resultGeneration) return header;
  return header + `Cancellation: ${cancellation.cause} — ${cancellation.reason}\n\n`;
}

function resultBody(record: AgentRecord, waitOutcome: WaitOutcome): string {
  if (record.status === "waiting_for_reset") {
    return (
      `Agent is paused until its provider usage window resets (${formatResetAt(record.usageLimit?.resetAt)}); ` +
      "it resumes on the same model and reports through its completion notification."
    );
  }
  if (isRunningStatus(record.status) || record.status === "queued") {
    return waitOutcome === "timed-out"
      ? formatResultReadTimeout(record.id, record.status)
      : `Agent is still ${record.status}. Retrieve the result only after its completion notification.`;
  }
  if (record.status === "error") return `Error: ${record.error}${partialOutputSuffix(record)}`;
  return nonEmptyText(record.result?.trim()) ?? "No output.";
}

function conversationSuffix(record: AgentRecord, verbose: boolean | undefined): string {
  if (!verbose || !record.session) return "";
  const conversation = getAgentConversation(record.session);
  return conversation ? `\n\n--- Agent Conversation ---\n${conversation}` : "";
}

async function readAgentResult(
  rt: SubagentsRuntime,
  params: ResultParams,
  signal: AbortSignal | undefined,
) {
  const record = rt.registry.resolveAgentRef(params.agent_id);
  if (!record) {
    const dormant = rt.revival.findTopLevelDormant(params.agent_id);
    if (dormant !== undefined) return rt.revival.readDormantResult(dormant, params.verbose);
  }
  if (!record || record.parentAgentId) {
    return errorResult(`Agent not found: "${params.agent_id}". It may have been cleaned up.`);
  }

  const attempt = await claimResultRead(record, signal, params.wait);
  if (attempt.kind === "early") return attempt.result;

  let output = resultHeader(record) + resultBody(record, attempt.waitOutcome);
  if (attempt.claim.kind === "terminal") {
    rt.notifications.cancelNudge(record.id);
    rt.core.manager.journalRecord(record.id);
  }
  output += conversationSuffix(record, params.verbose);
  return textResult(output, buildRecordDetails(record));
}

function getResultTool(rt: SubagentsRuntime) {
  return defineTool({
    name: SUBAGENT_TOOL_NAMES.GET_RESULT,
    label: "Get agent result",
    renderCall: delegationRenderers.renderCall,
    renderResult: delegationRenderers.renderResult,
    description: "Retrieve a background agent's status or terminal result.",
    promptSnippet: "Retrieve a terminal background-agent result",
    parameters: hostParams(
      obj(
        {
          agent_id: str({
            description: "Agent ID, handle, or assigned name.",
          }),
          wait: opt(
            bool({
              description: "Wait up to five seconds on the first active read.",
            }),
          ),
          verbose: opt(
            bool({
              description:
                "If true, include the agent's full conversation (messages + tool calls). Default: false.",
            }),
          ),
        },
        { open: true },
      ),
    ),
    execute: (_toolCallId, params, signal, _onUpdate, _ctx) => readAgentResult(rt, params, signal),
  });
}

function stoppedStateLine(record: AgentRecord): string {
  const tokens = formatLifetimeTokens(record);
  const contextPercent = getSessionContextPercent(record.session);
  const stateParts: string[] = [];
  if (tokens) stateParts.push(tokens);
  stateParts.push(`${record.toolUses} tool ${record.toolUses === 1 ? "use" : "uses"}`);
  if (contextPercent !== null) stateParts.push(`context ${Math.round(contextPercent)}% full`);
  if (record.compactionCount) {
    stateParts.push(
      `${record.compactionCount} compaction${record.compactionCount === 1 ? "" : "s"}`,
    );
  }
  return `Current state: ${stateParts.join(" · ")}\n`;
}

function abortForUser(rt: SubagentsRuntime, record: AgentRecord): ToolTextResult {
  if (!rt.core.manager.abort(record.id)) {
    return errorResult(`Failed to stop agent ${record.id}. It is no longer running or queued.`);
  }
  rt.notifications.emitLifecycle("subagents:stopped", rt.notifications.buildEventData(record));
  const stateLine = stoppedStateLine(record);
  if (resolveStopOutcome(record).kind === "pending") {
    return textResult(
      `Cancellation requested for agent ${record.id}; terminal result is still pending.\n` +
        stateLine +
        TERMINAL_RESULT_RETRIEVAL_GUIDANCE,
    );
  }
  return textResult(
    `Agent ${record.id} stopped and settled.\n` +
      stateLine +
      "Retrieve its terminal result exactly once with get_subagent_result.",
  );
}

function stopAgent(rt: SubagentsRuntime, agentId: string) {
  const live = rt.registry.resolveAgentRef(agentId);
  if (!live) {
    const dormant = rt.revival.findTopLevelDormant(agentId);
    if (dormant !== undefined) return rt.revival.stopDormantAgent(agentId, dormant);
  }
  const outcome = resolveStopOutcome(live);
  if (outcome.kind === "not_found") {
    return errorResult(`Agent not found: "${agentId}". It may have been cleaned up.`);
  }
  if (outcome.kind === "nested") {
    return errorResult(
      `Agent "${agentId}" is nested under another agent and cannot be stopped from the top-level orchestrator.`,
    );
  }
  const record = outcome.record;
  if (outcome.kind === "already_settled") {
    return textResult(
      `Agent "${agentId}" is already settled (status: ${record.status}). ` +
        "Its transcript is still readable with get_subagent_result.",
    );
  }
  if (outcome.kind === "pending") {
    return textResult(
      `Cancellation requested for agent ${record.id}; terminal result is still pending. ` +
        TERMINAL_RESULT_RETRIEVAL_GUIDANCE,
    );
  }
  return abortForUser(rt, record);
}

function stopTool(rt: SubagentsRuntime) {
  return defineTool({
    name: SUBAGENT_TOOL_NAMES.STOP,
    label: "Stop agent",
    description: "Stop a running or queued background agent.",
    promptSnippet: "Stop a running or queued agent.",
    parameters: hostParams(
      obj(
        {
          agent_id: str({
            description: "Agent ID, handle, or assigned name.",
          }),
        },
        { open: true },
      ),
    ),
    execute: (_toolCallId, params, _signal, _onUpdate, _ctx) =>
      promiseFrom(() => stopAgent(rt, params.agent_id)),
  });
}

export function installAgentControlTools(pi: ExtensionAPI, rt: SubagentsRuntime) {
  pi.registerTool(fastModeTool(rt));
  pi.registerTool(daybreakTool(rt));
  pi.registerTool(subagentTreeTool(rt));
  pi.registerTool(subagentStatusTool(rt));
  pi.registerTool(getResultTool(rt));
  pi.registerTool(stopTool(rt));
}
