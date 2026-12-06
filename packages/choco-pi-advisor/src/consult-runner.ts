import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { resolveModel } from "../../choco-pi-subagents/src/model-resolver.ts";
import { buildAdvisorPrompt } from "./consult.ts";
import { buildAdvisorExcerpt, countAdvisorCallsThisTurn } from "./excerpt.ts";
import { resolveAdvisorManager } from "./manager-slot.ts";
import { loadFlagshipPrimaries, loadPreferredVariants } from "./flagship-models.ts";
import { surfaceAdvisorWriteError, waitForAdvisorWrites } from "./preferences-section.ts";
import { selectAdvisorModel } from "./select-model.ts";
import {
  type AdvisorSettings,
  loadAdvisorSettings,
  type migrateLegacyAdvisorSettings,
} from "./settings.ts";

const SESSION_ENDED = "advisor consult failed: session ended";
const ABORTED = "advisor consult failed: aborted";

type Failure = { ok: false; message: string };
type Outcome<T> = { ok: true; value: T } | Failure;

function fail(message: string): Failure {
  return { ok: false, message };
}

export type AdvisorState = {
  pi: ExtensionAPI;
  agentDir: string;
  migration: ReturnType<typeof migrateLegacyAdvisorSettings>;
  settingsByCwd: Map<string, AdvisorSettings>;
  active: boolean;
  generation: number;
  migrationWarningsShown: boolean;
};

export type ConsultRequest = {
  state: AdvisorState;
  ctx: ExtensionContext;
  cwd: string;
  question: string;
  context: string | undefined;
  signal: AbortSignal | undefined;
  onUpdate: ((text: string) => void) | undefined;
  current: () => boolean;
};

type AdvisorManager = NonNullable<ReturnType<typeof resolveAdvisorManager>>;

type ConsultPlan = {
  manager: AdvisorManager;
  settings: AdvisorSettings;
  model: Model<Api>;
  switchNotice: string | undefined;
  entries: SessionEntry[];
};
async function loadConsultSettings(request: ConsultRequest): Promise<Outcome<AdvisorSettings>> {
  const { state, ctx, current } = request;
  if (!current()) return fail(SESSION_ENDED);
  await waitForAdvisorWrites();
  if (!current()) return fail(SESSION_ENDED);
  surfaceAdvisorWriteError(ctx);
  await state.migration;
  if (!current()) return fail(SESSION_ENDED);
  const loaded = await loadAdvisorSettings(state.agentDir);
  if (!current()) return fail(SESSION_ENDED);
  if (request.signal?.aborted) return fail(ABORTED);
  state.settingsByCwd.set(request.cwd, loaded.settings);
  if (ctx.hasUI) for (const warning of loaded.warnings) ctx.ui.notify(warning, "warning");
  return { ok: true, value: loaded.settings };
}

function perTurnCapMessage(settings: AdvisorSettings, entries: SessionEntry[]): string | undefined {
  if (settings.maxUses === undefined) return undefined;
  if (countAdvisorCallsThisTurn(entries) < settings.maxUses) return undefined;
  return `advisor per-turn cap reached (maxUses=${settings.maxUses}); continue without a consult or raise it in /preferences`;
}

async function selectConsultModel(
  request: ConsultRequest,
  settings: AdvisorSettings,
): Promise<Outcome<{ model: Model<Api>; switchNotice: string | undefined }>> {
  const { ctx } = request;
  const unavailable = `advisor model not available: ${settings.model}`;
  const resolution = resolveModel(settings.model, ctx.modelRegistry);
  if (resolution.tag === "error") return fail(unavailable);
  const selection = await selectAdvisorModel(
    resolution.model,
    ctx.model,
    ctx.modelRegistry,
    () => loadFlagshipPrimaries(),
    () => loadPreferredVariants(),
  );
  if (!request.current()) return fail(SESSION_ENDED);
  if (selection.tag === "disabled") return fail(selection.message);
  const model = ctx.modelRegistry.find(selection.model.provider, selection.model.id);
  if (!model) return fail(unavailable);
  return { ok: true, value: { model, switchNotice: selection.notice } };
}

async function runConsultAgent(request: ConsultRequest, plan: ConsultPlan): Promise<string> {
  const { state, ctx, signal, onUpdate, current } = request;
  const { manager, settings, model } = plan;
  const prompt = buildAdvisorPrompt(
    buildAdvisorExcerpt(plan.entries),
    request.context,
    request.question,
  );
  const id = manager.spawnInternal(state.pi, ctx, "advisor", prompt, {
    description: "Advisor consult",
    model,
    thinkingLevel: settings.effort,
    isBackground: false,
    signal,
    onTextDelta: (_delta, fullText) => {
      if (current() && !signal?.aborted) onUpdate?.(fullText);
    },
  });
  onUpdate?.("advisor consult running…");
  const record = manager.getRecord(id);
  if (!record || !(record.promise instanceof Promise))
    return "advisor consult failed: missing agent record";
  await record.promise;
  const { status, result, error } = record;
  manager.disposeSettledRecord?.(id);
  if (!current()) return SESSION_ENDED;
  if (signal?.aborted) return ABORTED;
  if (status !== "completed")
    return `advisor consult failed: ${error ?? status ?? "unknown status"}`;
  return `${plan.switchNotice ? `${plan.switchNotice}\n` : ""}${result ?? ""}\n\nadvisor: ${model.provider}/${model.id} effort=${settings.effort}`;
}

function consultInterruption(request: ConsultRequest): string | undefined {
  if (!request.current()) return SESSION_ENDED;
  if (request.signal?.aborted) return ABORTED;
  return undefined;
}

export async function runAdvisorConsult(request: ConsultRequest): Promise<string> {
  const loaded = await loadConsultSettings(request);
  const interruptedAfterSettings = consultInterruption(request);
  if (interruptedAfterSettings !== undefined) return interruptedAfterSettings;
  if (!loaded.ok) return loaded.message;
  const settings = loaded.value;
  if (!settings.enabled) return "advisor is disabled in /preferences";
  const entries = request.ctx.sessionManager.getBranch();
  const capMessage = perTurnCapMessage(settings, entries);
  if (capMessage !== undefined) return capMessage;
  const selected = await selectConsultModel(request, settings);
  const interruptedAfterModel = consultInterruption(request);
  if (interruptedAfterModel !== undefined) return interruptedAfterModel;
  if (!selected.ok) return selected.message;
  const manager = resolveAdvisorManager();
  if (!manager)
    return "advisor consult failed: the subagents package is not loaded or cannot spawn internal agents";
  return runConsultAgent(request, { manager, settings, entries, ...selected.value });
}
