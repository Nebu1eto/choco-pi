import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { isMistralTarget, type MistralModelRef } from "@choco-pi/shared/mistral-model";
import { getAgentConfig } from "../agent-types.ts";

let defaultMaxTurns: number | undefined;

export function normalizeMaxTurns(n: number | undefined): number | undefined {
  if (n == null || n === 0) return undefined;
  return Math.max(1, n);
}

export function resolveAgentMaxTurns(
  type: string,
  explicit: number | undefined,
): number | undefined {
  return normalizeMaxTurns(explicit ?? getAgentConfig(type)?.maxTurns ?? defaultMaxTurns);
}

export function getDefaultMaxTurns(): number | undefined {
  return defaultMaxTurns;
}
export function setDefaultMaxTurns(n: number | undefined): void {
  defaultMaxTurns = normalizeMaxTurns(n);
}

let rememberAgents = true;

export function getRememberAgents(): boolean {
  return rememberAgents;
}
export function setRememberAgents(b: boolean): void {
  rememberAgents = b;
}

let graceTurns = 5;

export function getGraceTurns(): number {
  return graceTurns;
}
export function setGraceTurns(n: number): void {
  graceTurns = Math.max(1, n);
}

export function forwardAbortSignal(session: AgentSession, signal?: AbortSignal): () => void {
  if (!signal) return () => {};
  const abortSession = () => {
    session.clearQueue();
    session.abort();
  };
  if (signal.aborted) {
    abortSession();
    return () => {};
  }
  const onAbort = () => abortSession();
  signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
}

export type FinishAttemptCallback = () => { steer?: string; failure?: string } | undefined;

export type TurnLimitSession = Pick<
  AgentSession,
  "subscribe" | "steer" | "abort" | "clearQueue"
> & {
  readonly agent?: Pick<AgentSession["agent"], "beforeToolCall">;
  readonly model?: MistralModelRef;
};

const TURN_LIMIT_STEER =
  "You have reached your turn limit. Wrap up immediately — provide your final answer now.";
/** Second steer line, sent only to models in the Mistral `turn_limit` allowlist. */
const TURN_LIMIT_NO_TOOLS = "Do not call more tools.";
export const TURN_LIMIT_TOOL_BLOCK_REASON =
  "Turn limit reached: tool calls are disabled. Reply now with your final answer, using only what you already have.";

export interface TurnLimitOptions {
  maxTurns: number | undefined;
  signal?: AbortSignal;
  onTurnEnd?: (turnCount: number) => void;
  onFinishAttempt?: FinishAttemptCallback;
}

interface TurnLimitState {
  turnCount: number;
  softLimitReached: boolean;
  aborted: boolean;
  failure: string | undefined;
  active: boolean;
  readonly corrections: Promise<void>[];
  correctionError: { error: unknown } | undefined;
}

type TurnEndMessage = Extract<AgentSessionEvent, { type: "turn_end" }>["message"];

export function installRunnerTurnLimit(session: TurnLimitSession, options: TurnLimitOptions) {
  const state: TurnLimitState = {
    turnCount: 0,
    softLimitReached: false,
    aborted: false,
    failure: undefined,
    active: true,
    corrections: [],
    correctionError: undefined,
  };
  const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
    if (event.type !== "turn_end") return;
    onRunnerTurnEnd(session, options, state, event.message);
  });
  const restoreToolBlock = installMistralToolBlock(session, options, state);
  return {
    getAborted: () => state.aborted,
    getSteered: () => state.softLimitReached,
    getFailure: () => state.failure,
    async settleCorrections() {
      await Promise.all(state.corrections);
      if (state.correctionError) throw state.correctionError.error;
    },
    unsubscribe() {
      state.active = false;
      unsubscribe();
      restoreToolBlock();
    },
  };
}

function onRunnerTurnEnd(
  session: TurnLimitSession,
  options: TurnLimitOptions,
  state: TurnLimitState,
  message: TurnEndMessage,
): void {
  state.turnCount++;
  options.onTurnEnd?.(state.turnCount);

  if (options.signal?.aborted) {
    session.clearQueue();
    return;
  }
  if (options.onFinishAttempt && isFinishAttempt(message)) {
    handleFinishAttempt(session, options, state);
  }
  enforceTurnLimit(session, options, state);
}

function isFinishAttempt(message: TurnEndMessage): boolean {
  return (
    message.role === "assistant" && !message.content.some((block) => block.type === "toolCall")
  );
}

function handleFinishAttempt(
  session: TurnLimitSession,
  options: TurnLimitOptions,
  state: TurnLimitState,
): void {
  const correction = options.onFinishAttempt?.();
  state.failure = correction?.failure;
  if (!correction?.steer) return;
  state.corrections.push(steerDependencyCorrection(session, options, state, correction.steer));
}

async function steerDependencyCorrection(
  session: TurnLimitSession,
  options: TurnLimitOptions,
  state: TurnLimitState,
  steerText: string,
): Promise<void> {
  const onFinishAttempt = options.onFinishAttempt;
  try {
    const disposition = await session.steer(steerText, undefined, { source: "extension" });
    if (!state.active || options.signal?.aborted || disposition === "queued") return;
    state.failure = onFinishAttempt?.()?.failure ?? "Dependency correction was not queued.";
  } catch (error) {
    state.correctionError = { error };
  }
}

function enforceTurnLimit(
  session: TurnLimitSession,
  options: TurnLimitOptions,
  state: TurnLimitState,
): void {
  if (options.maxTurns == null) return;
  if (!state.softLimitReached && state.turnCount >= options.maxTurns) {
    state.softLimitReached = true;
    session.steer(
      isMistralTarget(session.model, "turn_limit")
        ? TURN_LIMIT_STEER + "\n" + TURN_LIMIT_NO_TOOLS
        : TURN_LIMIT_STEER,
    );
  } else if (state.softLimitReached && state.turnCount >= options.maxTurns + graceTurns) {
    state.aborted = true;
    session.abort();
  }
}

/**
 * For allowlisted Mistral children only, refuse tool calls from the second-to-last grace turn on,
 * so the final turn before the hard stop must be an answer. Other models get no hook at all.
 */
function installMistralToolBlock(
  session: TurnLimitSession,
  options: TurnLimitOptions,
  state: TurnLimitState,
): () => void {
  const agent = session.agent;
  if (!agent || options.maxTurns == null || !isMistralTarget(session.model, "turn_limit")) {
    return () => {};
  }
  const maxTurns = options.maxTurns;
  const prior = agent.beforeToolCall;
  const blocking: NonNullable<typeof prior> = async (context, signal) => {
    if (
      state.softLimitReached &&
      state.turnCount >= maxTurns + Math.max(0, graceTurns - 2) &&
      isMistralTarget(session.model, "turn_limit")
    ) {
      return { block: true, reason: TURN_LIMIT_TOOL_BLOCK_REASON };
    }
    return prior?.(context, signal);
  };
  agent.beforeToolCall = blocking;
  return () => {
    if (agent.beforeToolCall === blocking) agent.beforeToolCall = prior;
  };
}
