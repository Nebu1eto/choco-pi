import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PolishedTuiConfig } from "./config.ts";
import type { EditorOwnership } from "./editor-ownership.ts";
import type { FooterOwnership } from "./footer-ownership.ts";
import { buildSessionDurationLabel, formatTimeLabel } from "./format.ts";
import type { SessionLifecycle } from "./session-lifecycle.ts";
import { createSessionTimerTick } from "./session-timer.ts";
import type { FooterState } from "./state.ts";
import type { AgentDurationClock } from "./working-line.ts";

export type SessionTimerHost = {
  readonly lifecycle: SessionLifecycle;
  readonly state: FooterState;
  readonly config: PolishedTuiConfig;
  readonly footer: Pick<FooterOwnership, "references" | "isStarshipOwned">;
  refresh(): void;
};

export class SessionTimer {
  readonly #host: SessionTimerHost;
  #stop: () => void = () => {};
  #requirements = "";

  constructor(host: SessionTimerHost) {
    this.#host = host;
  }

  stop(): void {
    this.#stop();
  }

  reconcile(): void {
    const references = this.#host.footer.references();
    const needsTime = references.has("time");
    const needsDuration = references.has("session_duration");
    const requirements = needsTime || needsDuration ? `${needsTime}:${needsDuration}` : "";
    if (
      !this.#host.lifecycle.isCurrent() ||
      !this.#host.footer.isStarshipOwned() ||
      !requirements
    ) {
      this.#stop();
      this.#requirements = "";
      return;
    }
    if (this.#requirements === requirements) return;

    this.#stop();
    this.#requirements = requirements;
    this.#start(needsTime, needsDuration);
  }

  #start(needsTime: boolean, needsDuration: boolean): void {
    const host = this.#host;
    const tick = createSessionTimerTick({
      needsTime,
      needsDuration,
      timeLabel: () => formatTimeLabel(host.config.icons.time),
      durationLabel: () =>
        host.state.sessionStartEpoch ? buildSessionDurationLabel(host.state.sessionStartEpoch) : "",
      refresh: () => {
        host.refresh();
      },
    });
    const timer = setInterval(() => {
      if (!host.lifecycle.isCurrent()) return;
      tick();
    }, 1000);
    this.#stop = () => {
      clearInterval(timer);
      this.#requirements = "";
      this.#stop = () => {};
    };
  }
}

export type AgentTimerHost = {
  readonly lifecycle: SessionLifecycle;
  readonly clock: AgentDurationClock;
  readonly activeContext: ExtensionContext | undefined;
  readonly editor: Pick<EditorOwnership, "ownsInstalled" | "reconcileIfDisowned">;
  minimalistTimerShown(): boolean;
  refresh(): void;
};

export class AgentTimer {
  readonly #host: AgentTimerHost;
  #runActive = false;
  #decorationActive = false;
  #durationUpdatesActive = false;
  #stopDurationUpdates: () => void = () => {};

  constructor(host: AgentTimerHost) {
    this.#host = host;
  }

  get runActive(): boolean {
    return this.#runActive;
  }

  reconcile(): void {
    if (!this.#timerNeeded()) {
      this.#cancelDurationUpdates();
      return;
    }
    if (this.#durationUpdatesActive) return;
    this.#durationUpdatesActive = true;
    this.#stopDurationUpdates = this.#host.clock.subscribe(() => {
      this.#onDurationTick();
    });
  }

  setDecorationActive(active: boolean): void {
    const next = this.#host.lifecycle.isCurrent() && active && this.#host.editor.ownsInstalled();
    if (this.#decorationActive === next) return;
    this.#decorationActive = next;
    this.reconcile();
  }

  startTurn(interactionStarted: boolean): void {
    this.#runActive = true;
    if (interactionStarted) this.#host.clock.start();
    this.#reconcileAndRefresh();
  }

  pause(): void {
    this.#runActive = false;
    this.#reconcileAndRefresh();
  }

  settle(nextStartedAt?: number): void {
    this.#runActive = nextStartedAt !== undefined;
    if (nextStartedAt === undefined) this.#host.clock.finish();
    else this.#host.clock.start(nextStartedAt);
    this.#reconcileAndRefresh();
  }

  reset(): void {
    this.#cancelDurationUpdates();
    this.#runActive = false;
    this.#host.clock.reset();
  }

  #reconcileAndRefresh(): void {
    this.reconcile();
    this.#host.refresh();
  }

  #cancelDurationUpdates(): void {
    this.#stopDurationUpdates();
    this.#stopDurationUpdates = () => {};
    this.#durationUpdatesActive = false;
  }

  #timerNeeded(): boolean {
    if (!this.#host.lifecycle.isCurrent() || !this.#runActive) return false;
    if (!this.#host.clock.isActive() || !this.#decorationActive) return false;
    return this.#host.minimalistTimerShown();
  }

  #onDurationTick(): void {
    const ctx = this.#host.activeContext;
    if (ctx) this.#host.editor.reconcileIfDisowned(ctx);
    this.reconcile();
    if (this.#durationUpdatesActive) this.#host.refresh();
  }
}
