import { bool, compile, num, obj, oneOf, opt, str, type Static } from "@earendil-works/pi-schema";

const COMPACTION_INPUT_SOURCES = ["canonical", "reconstructed"] as const;
const COMPACTION_TRANSPORTS = ["websocket", "sse"] as const;
const COMPACTION_CONTINUATIONS = [
  "disabled",
  "native_steering_full",
  "no_session_cache_entry",
  "no_continuation",
  "body_mismatch",
  "input_shorter_than_baseline",
  "input_prefix_mismatch",
  "missing_previous_response_id",
  "delta",
] as const;
const COMPACTION_REPLAY_DECISIONS = [
  "validated",
  "not_applicable",
  "no_state",
  "model_mismatch",
  "identity_mismatch",
  "input_shorter_than_baseline",
  "request_prefix_mismatch",
  "response_prefix_mismatch",
] as const;

export type CodexCompactionInputSource = (typeof COMPACTION_INPUT_SOURCES)[number];
export type CodexCompactionContinuation = (typeof COMPACTION_CONTINUATIONS)[number];
export type CodexCompactionReplayDecision = (typeof COMPACTION_REPLAY_DECISIONS)[number];

const optionalCount = opt(num({ minimum: 0 }));

export const CodexCompactionDiagnosticSchema = obj(
  {
    model: opt(str()),
    inputSource: oneOf(COMPACTION_INPUT_SOURCES),
    canonicalReplay: oneOf(COMPACTION_REPLAY_DECISIONS),
    checkpointReused: bool(),
    checkpointModel: opt(str()),
    transport: opt(oneOf(COMPACTION_TRANSPORTS)),
    continuation: opt(oneOf(COMPACTION_CONTINUATIONS)),
    previousResponseId: opt(bool()),
    fullInputItems: optionalCount,
    sentInputItems: optionalCount,
    rewrittenToolOutputs: optionalCount,
  },
  { open: true },
);

export type CodexCompactionDiagnostic = Static<typeof CodexCompactionDiagnosticSchema>;

export const isCodexCompactionDiagnostic = compile(CodexCompactionDiagnosticSchema).check;

export const COMPACTION_CACHE_DIAGNOSTIC_THRESHOLD = 0.8;

function readable(value: string): string {
  return value.replaceAll("_", " ");
}

export function formatCompactionCacheDiagnostic(
  usage: { inputTokens: number; cachedInputTokens: number },
  diagnostic: CodexCompactionDiagnostic | undefined,
): string | undefined {
  if (!isCodexCompactionDiagnostic(diagnostic) || usage.inputTokens <= 0) return undefined;
  if (usage.cachedInputTokens / usage.inputTokens >= COMPACTION_CACHE_DIAGNOSTIC_THRESHOLD)
    return undefined;

  const reasons: string[] = [];
  if (diagnostic.inputSource === "reconstructed") {
    reasons.push(`reconstructed history: ${readable(diagnostic.canonicalReplay)}`);
  } else {
    reasons.push("canonical replay");
  }
  if (diagnostic.transport === "sse") {
    reasons.push("SSE full request");
  } else if (diagnostic.transport === "websocket") {
    if (diagnostic.continuation === "delta") reasons.push("WS delta");
    else reasons.push(`WS full: ${readable(diagnostic.continuation ?? "no_continuation")}`);
  }
  if (diagnostic.checkpointReused) {
    reasons.push(
      `checkpoint reused${diagnostic.checkpointModel ? ` (recorded model ${diagnostic.checkpointModel})` : ""}`,
    );
  }
  if (diagnostic.rewrittenToolOutputs) {
    reasons.push(
      `${diagnostic.rewrittenToolOutputs} tool output${diagnostic.rewrittenToolOutputs === 1 ? "" : "s"} shortened`,
    );
  }
  return `(${reasons.join("; ")})`;
}
