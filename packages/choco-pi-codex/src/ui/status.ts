import { conditionalProperties } from "@choco-pi/code-mode/runtime-values";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AdapterState } from "../adapter/activation/state.ts";
import type { CodexRuntimePlan } from "../adapter/activation/runtime-plan.ts";
import { STATUS_KEY, buildStatusText } from "../adapter/activation/tool-set.ts";
import {
  isCanonicalCodexSubscriptionModel,
  isResponsesContext,
} from "../adapter/prompt/codex-model.ts";
import { snapshotCodexFastModeDecision } from "../providers/openai-codex/fast-mode-decision.ts";
import { snapshotCodexDaybreakDecision } from "../providers/openai-codex/daybreak-decision.ts";
import type { CodexDaybreakDecision } from "../providers/openai-codex/daybreak-types.ts";
import { isOpenAISubscriptionSignInModel } from "../adapter/openai-sign-in.ts";
import { contextModel } from "../context-model.ts";

const DAYBREAK_OUTCOME_STATUS = {
  off: "Daybreak pending (checking)",
  pending: "Daybreak pending (checking)",
  blue: "Daybreak on",
  red: "Daybreak on",
  "not-granted": "Daybreak requested (not granted)",
  "model-not-supported": "Daybreak unavailable (model unsupported)",
  "auth-not-eligible": "Daybreak requested (auth not eligible)",
  "lookup-failed": "Daybreak requested (lookup failed)",
  "security-key-required": "Daybreak requested (sign in with security key: /login openai-codex)",
} satisfies Record<CodexDaybreakDecision["outcome"], string>;

export function formatDaybreakStatus(
  decision: Pick<CodexDaybreakDecision, "requested" | "outcome" | "reason">,
): string {
  if (!decision.requested) return "Daybreak off";
  if (decision.reason) return `Daybreak unavailable (${decision.reason})`;
  return DAYBREAK_OUTCOME_STATUS[decision.outcome];
}

export function formatFastModeUnavailableStatus(decision: {
  readonly requested: boolean;
  readonly active: boolean;
  readonly reason?: string | undefined;
}): string {
  return decision.requested && !decision.active && decision.reason
    ? `Fast unavailable (${decision.reason})`
    : "";
}

export function renderCodexStatus(
  ctx: ExtensionContext,
  state: AdapterState,
  plan: Extract<CodexRuntimePlan, { kind: "normal" | "code" | "notebook" }>,
): void {
  const config = state.config;
  const model = contextModel(ctx);
  const signIn = isOpenAISubscriptionSignInModel(ctx.model, ctx.modelRegistry);
  const daybreak = snapshotCodexDaybreakDecision(
    ctx.sessionManager.getSessionId(),
    ctx.model,
    signIn,
  );
  const fast = model
    ? snapshotCodexFastModeDecision(
        ctx.sessionManager.getSessionId(),
        model,

        config.openai.fast,
        signIn,
      )
    : undefined;
  const fastActive = fast?.active ?? false;
  const fastNote = fast ? formatFastModeUnavailableStatus(fast) : "";
  const daybreakNote =
    isCanonicalCodexSubscriptionModel(ctx.model) || daybreak.reason
      ? formatDaybreakStatus(daybreak)
      : "";
  if (!ctx.hasUI) return;
  if (!state.config.ui.statusLine) {
    ctx.ui.setStatus(STATUS_KEY, undefined);
    return;
  }
  ctx.ui.setStatus(
    STATUS_KEY,
    buildStatusText(
      {
        mode: plan.kind,
        useOnAllModels: config.scope.allProviders === "on",
        additionalProvider: plan.configuredProvider,
        fast: fastActive,
        webSearch: plan.toolNames.includes("web_run"),
        compaction: plan.nativeCompaction,
        weeklyUsageLeft: state.weeklyUsageLeft,
        ...conditionalProperties(isResponsesContext(ctx), {
          verbosity: config.openai.verbosity,
        }),
      },
      ctx.ui.theme,
    ) +
      (fastNote ? ctx.ui.theme.fg("dim", ` • ${fastNote}`) : "") +
      (daybreakNote ? ctx.ui.theme.fg("dim", ` • ${daybreakNote}`) : ""),
  );
}
