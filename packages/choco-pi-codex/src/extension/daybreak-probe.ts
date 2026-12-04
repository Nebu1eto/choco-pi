import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  beginCodexDaybreakRequest,
  getCodexDaybreakController,
  resolveCodexDaybreakTicket,
} from "../providers/openai-codex/daybreak-decision.ts";
import type { DaybreakController } from "../providers/openai-codex/daybreak-types.ts";
import { isOpenAIPlatformModel } from "../adapter/openai-sign-in.ts";
import { withLiveCtx } from "./live-context.ts";

export type DaybreakProbeContext = Pick<ExtensionContext, "model"> & {
  modelRegistry: Pick<ExtensionContext["modelRegistry"], "getApiKeyAndHeaders">;
  sessionManager: Pick<ExtensionContext["sessionManager"], "getSessionId">;
};

interface DaybreakProbeState {
  epoch: number;
  pending: (() => Promise<void>) | undefined;
  flight: Promise<void> | undefined;
  unsubscribe: (() => void) | undefined;
  subscribedController: DaybreakController | undefined;
}

interface DaybreakProbeBinding {
  readonly owner: number;
  readonly sessionId: string;
  readonly model: Model<Api> | undefined;
  readonly registry: DaybreakProbeContext["modelRegistry"];
}

export function createCodexDaybreakProbe() {
  const probe: DaybreakProbeState = {
    epoch: 0,
    pending: undefined,
    flight: undefined,
    unsubscribe: undefined,
    subscribedController: undefined,
  };

  const bind = (ctx: DaybreakProbeContext): Promise<void> => {
    const binding: DaybreakProbeBinding = {
      owner: ++probe.epoch,
      sessionId: ctx.sessionManager.getSessionId(),
      model: ctx.model ? { ...ctx.model } : undefined,
      registry: ctx.modelRegistry,
    };
    releaseControllerSubscription(probe);
    const initialController = getCodexDaybreakController(binding.sessionId);
    const initialState = initialController?.getState();
    if (initialState?.requested) initialController?.report("pending", initialState.revision);
    const schedule = (): Promise<void> => {
      probe.pending = () => runDaybreakProbe(probe, binding, schedule);
      return drainDaybreakProbe(probe);
    };
    return schedule();
  };

  const dispose = (): void => {
    probe.epoch++;
    probe.pending = undefined;
    releaseControllerSubscription(probe);
  };
  return { bind, dispose, settled: (): Promise<void> => probe.flight ?? Promise.resolve() };
}

function drainDaybreakProbe(probe: DaybreakProbeState): Promise<void> {
  if (probe.flight) return probe.flight;
  const promise = (async () => {
    await new Promise<void>((done) => setImmediate(done));
    while (probe.pending) {
      const next = probe.pending;
      probe.pending = undefined;
      await next();
    }
  })().finally(() => {
    if (probe.flight === promise) probe.flight = undefined;
  });
  probe.flight = promise;
  return promise;
}

function releaseControllerSubscription(probe: DaybreakProbeState): void {
  probe.unsubscribe?.();
  probe.unsubscribe = undefined;
  probe.subscribedController = undefined;
}

function subscribeToController(
  probe: DaybreakProbeState,
  controller: DaybreakController,
  schedule: () => Promise<void>,
): void {
  probe.unsubscribe?.();
  probe.subscribedController = controller;
  let observedRevision = controller.getState().revision;
  probe.unsubscribe = controller.subscribe(() => {
    const state = controller.getState();
    if (state.revision === observedRevision) return;
    observedRevision = state.revision;
    void schedule();
  });
}

async function runDaybreakProbe(
  probe: DaybreakProbeState,
  binding: DaybreakProbeBinding,
  schedule: () => Promise<void>,
): Promise<void> {
  const { owner, sessionId, model, registry } = binding;
  if (owner !== probe.epoch) return;
  const controller = getCodexDaybreakController(sessionId);
  if (!controller) return;
  if (probe.subscribedController !== controller) subscribeToController(probe, controller, schedule);
  const state = controller.getState();
  if (!state.requested || !model) return;
  if (isOpenAIPlatformModel(model)) {
    controller.report("auth-not-eligible", state.revision);
    return;
  }
  controller.report("pending", state.revision);
  const probeRevision = state.revision;
  const isCurrent = (): boolean =>
    owner === probe.epoch &&
    getCodexDaybreakController(sessionId) === controller &&
    controller.getState().generation === state.generation &&
    controller.getState().revision === probeRevision;
  if (!isCurrent()) return;
  const auth = await withLiveCtx(() => registry.getApiKeyAndHeaders(model));
  if (!isCurrent() || !auth) return;
  const ticket = beginCodexDaybreakRequest({
    sessionId,
    model: auth.ok && auth.baseUrl ? { ...model, baseUrl: auth.baseUrl } : model,
    credentials: auth.ok
      ? { apiKey: auth.apiKey, headers: auth.headers, modelHeaders: model.headers }
      : undefined,
    isCurrent,
  });
  await resolveCodexDaybreakTicket(ticket);
}

export function registerCodexDaybreakProbe(pi: ExtensionAPI): void {
  const probe = createCodexDaybreakProbe();
  pi.on("session_start", (_event, ctx) => {
    void probe.bind(ctx);
  });
  pi.on("session_tree", (_event, ctx) => {
    void probe.bind(ctx);
  });
  pi.on("model_select", (_event, ctx) => {
    void probe.bind(ctx);
  });
  pi.on("session_before_switch", () => {
    probe.dispose();
  });
  pi.on("session_before_fork", () => {
    probe.dispose();
  });
  pi.on("session_shutdown", () => {
    probe.dispose();
  });
}
