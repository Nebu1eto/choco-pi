import { arr, int, nullable, obj, oneOf, str, type Static } from "@earendil-works/pi-schema";

export const RESTART_SETTINGS = { enabled: true, text: true, minReductionTokens: 0 };
export const RESTART_PHASES = ["persist", "recover", "reload"] as const;
export type RestartPhase = (typeof RESTART_PHASES)[number];
export const WORKER_CHECKS = ["post-adoption-transport", "kept-suffix-exact"] as const;
export const PHASE_RECORD = "restart-phase";

export const PhaseUsageSchema = nullable(
  obj(
    {
      requests: int(),
      inputTokens: int(),
      outputTokens: int(),
      unreported: int(),
    },
    { open: true },
  ),
);

export const PhaseResultSchema = obj(
  {
    phase: oneOf(["persist", "recover", "reload"]),
    sessionFile: str(),
    candidateIds: arr(str()),
    coordinatorState: str(),
    coordinatorReason: nullable(str()),
    summaryDispatches: int(),
    checkpointCandidateIds: arr(str()),
    checks: obj(
      {
        "post-adoption-transport": str(),
        "kept-suffix-exact": str(),
      },
      { open: true },
    ),
    usage: PhaseUsageSchema,
  },
  { open: true },
);
export type PhaseResult = Static<typeof PhaseResultSchema>;
