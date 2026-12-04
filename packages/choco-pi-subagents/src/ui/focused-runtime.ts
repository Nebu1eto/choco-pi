import { isCanonicalCodexSubscriptionModel } from "@choco-pi/shared/codex-model";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { AgentRecord } from "../types.ts";
import { getSessionContextUsage, getSessionCost } from "../usage.ts";
import { decideSessionFastMode } from "../fast-mode-bridge.ts";
import { getSessionDaybreak, type DaybreakOutcome } from "../daybreak-bridge.ts";
import { isString } from "../value-guards.ts";

export const FOCUSED_AGENT_RUNTIME_SYMBOL = Symbol.for("choco-pi.subagents.focused-agent-runtime");

export interface FocusedAgentRuntime {
  modelId: string;
  modelName: string;
  provider: string;
  api?: string;
  baseUrl?: string;
  thinking: string;
  costTotal: number | null;
  contextPercent: number | null;
  contextWindow: number | null;
  sessionId: string;
  fastModeRequested: boolean;
  fastModeSupported: boolean;
  fastModeActive: boolean;
  fastModeRevision: number;
  daybreakRequested?: boolean | "auto";
  daybreakOutcome?: DaybreakOutcome;
  daybreakRevision?: number;
}

export interface FocusedAgentRuntimeSource {
  current: () => FocusedAgentRuntime | undefined;
}

interface FocusedAgentRuntimeRegistry {
  [FOCUSED_AGENT_RUNTIME_SYMBOL]?: FocusedAgentRuntimeSource;
}

type SessionModel = AgentSession["model"];

type FastModeRuntime = Pick<
  FocusedAgentRuntime,
  "fastModeRequested" | "fastModeSupported" | "fastModeActive" | "fastModeRevision"
>;

function fastModeRuntime(
  record: AgentRecord,
  sessionId: string,
  model: SessionModel,
): FastModeRuntime {
  const fastMode = decideSessionFastMode(sessionId, model);
  return {
    fastModeRequested: fastMode?.requested ?? record.fastModeRequested ?? false,
    fastModeSupported: fastMode?.supported ?? false,
    fastModeActive: fastMode?.active ?? false,
    fastModeRevision: fastMode?.revision ?? record.fastModeRevision ?? 0,
  };
}

function applyModelEndpoint(runtime: FocusedAgentRuntime, model: SessionModel): void {
  const api: unknown = model?.api;
  if (isString(api) && api !== "") runtime.api = api;
  if (model?.baseUrl) runtime.baseUrl = model.baseUrl;
}

function applyDaybreak(
  runtime: FocusedAgentRuntime,
  record: AgentRecord,
  daybreak: ReturnType<typeof getSessionDaybreak>,
): void {
  runtime.daybreakRequested = daybreak?.requested ?? record.daybreakRequested ?? false;
  runtime.daybreakOutcome = daybreak?.outcome;
  runtime.daybreakRevision = daybreak?.revision ?? record.daybreakRevision ?? 0;
}

export function focusedAgentRuntime(record: AgentRecord): FocusedAgentRuntime | undefined {
  const session: AgentSession | undefined = record.session;
  if (!session) return undefined;
  const model = session.model;
  const context = getSessionContextUsage(session, model?.contextWindow);
  const sessionId = session.sessionManager?.getSessionId?.() ?? "";
  const fastMode = fastModeRuntime(record, sessionId, model);
  const daybreak = getSessionDaybreak(sessionId);
  const runtime: FocusedAgentRuntime = {
    modelId: model?.id ?? "",
    modelName: model?.name ?? "",
    provider: model?.provider ?? "",
    thinking: session.thinkingLevel,
    costTotal: getSessionCost(session, record.sessionCostBaseline),
    contextPercent: context.percent,
    contextWindow: context.contextWindow,
    sessionId,
    ...fastMode,
  };
  applyModelEndpoint(runtime, model);
  if (isCanonicalCodexSubscriptionModel(model)) applyDaybreak(runtime, record, daybreak);
  return runtime;
}

export function publishFocusedAgentRuntime(
  current: () => FocusedAgentRuntime | undefined,
): () => void {
  const source: FocusedAgentRuntimeSource = { current };
  try {
    // SAFETY: Both packages independently declare the optional Symbol.for slot;
    const registry = globalThis as typeof globalThis & FocusedAgentRuntimeRegistry;
    Object.defineProperty(registry, FOCUSED_AGENT_RUNTIME_SYMBOL, {
      configurable: true,
      writable: true,
      value: source,
    });
    return () => {
      if (registry[FOCUSED_AGENT_RUNTIME_SYMBOL] === source) {
        delete registry[FOCUSED_AGENT_RUNTIME_SYMBOL];
      }
    };
  } catch {
    return () => {};
  }
}
