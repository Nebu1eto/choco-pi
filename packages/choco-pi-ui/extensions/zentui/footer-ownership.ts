import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { FOOTER_FORMAT_ALIASES, type FooterStyle, type ZentuiConfig } from "./config.ts";
import { installFooter, installHiddenFooter } from "./footer.ts";
import { collectFooterFormatReferences, parseFooterFormat } from "./footer-format.ts";
import type { LiveContextController } from "./live-context.ts";
import type { ProjectRefreshController } from "./project-refresh-controller.ts";
import { type BoundaryValue, isBoundaryValue, isSymbol } from "./runtime-values.ts";
import type { SessionLifecycle } from "./session-lifecycle.ts";
import type { FooterState } from "./state.ts";
import type { SessionTimer } from "./ui-timers.ts";

const ZENTUI_FOOTER_OWNER = Symbol.for("pi-zentui.footer-owner");

const SEGMENT_REFERENCES = [
  ["sessionName", "session_name"],
  ["runtime", "runtime"],
  ["gitCommit", "git_commit"],
  ["gitMetrics", "git_metrics"],
  ["packageVersion", "package"],
  ["sessionDuration", "session_duration"],
  ["time", "time"],
] as const;

type InstalledFooterKind = "starship" | "hidden";

type FooterBookkeepingSnapshot = {
  token: symbol | undefined;
  requestRender: (() => void) | undefined;
  getExtensionStatuses: () => ReadonlyMap<string, string>;
};

export type FooterOwnershipHost = {
  readonly lifecycle: SessionLifecycle;
  readonly state: FooterState;
  readonly config: ZentuiConfig;
  readonly activeContext: ExtensionContext | undefined;
  readonly liveContext: LiveContextController;
  readonly sessionTimer: Pick<SessionTimer, "stop" | "reconcile">;
  readonly project: Pick<ProjectRefreshController, "schedule" | "reconcile">;
  refresh(): void;
};

export function activeFooterReferences(config: ZentuiConfig): Set<string> {
  const starship = config.components.footer.styles.starship;
  const references = starship.format
    ? collectFooterFormatReferences(parseFooterFormat(starship.format), FOOTER_FORMAT_ALIASES)
    : new Set<string>(
        SEGMENT_REFERENCES.filter(([segment]) => starship.segments[segment]).map(
          ([, name]) => name,
        ),
      );
  if (starship.responsive) {
    const compactTokens = parseFooterFormat(starship.compactFormat);
    for (const name of collectFooterFormatReferences(compactTokens, FOOTER_FORMAT_ALIASES)) {
      references.add(name);
    }
  }
  return references;
}

export function sameReferences(left: Set<string>, right: Set<string>): boolean {
  return left.size === right.size && [...left].every((name) => right.has(name));
}

export function ctxFooterOwner(ctx: ExtensionContext): BoundaryValue {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(ctx.ui, ZENTUI_FOOTER_OWNER);
    const owner: unknown = descriptor?.value;
    return isBoundaryValue(owner) ? owner : undefined;
  } catch {
    return undefined;
  }
}

function setStatusLineOwnership(ctx: ExtensionContext, token: symbol | undefined): void {
  try {
    if (token) Reflect.set(ctx.ui, ZENTUI_FOOTER_OWNER, token);
    else Reflect.deleteProperty(ctx.ui, ZENTUI_FOOTER_OWNER);
  } catch {}
}

function noExtensionStatuses(): ReadonlyMap<string, string> {
  return new Map();
}

export class FooterOwnership {
  readonly #host: FooterOwnershipHost;
  #kind: InstalledFooterKind | undefined;
  #token: symbol | undefined;
  #requestRender: (() => void) | undefined;
  #getExtensionStatuses: () => ReadonlyMap<string, string> = noExtensionStatuses;

  constructor(host: FooterOwnershipHost) {
    this.#host = host;
  }

  get requestRender(): (() => void) | undefined {
    return this.#requestRender;
  }

  extensionStatuses(): ReadonlyMap<string, string> {
    return this.#getExtensionStatuses();
  }

  adoptStaleOwner(ctx: ExtensionContext): void {
    const staleOwner = ctxFooterOwner(ctx);
    if (isSymbol(staleOwner)) this.#token = staleOwner;
  }

  isStarshipOwned(): boolean {
    return this.#kind === "starship" && this.#ownsActiveContext();
  }

  references(): Set<string> {
    return this.isStarshipOwned() ? activeFooterReferences(this.#host.config) : new Set<string>();
  }

  reconcile(ctx: ExtensionContext, style: FooterStyle): void {
    switch (style) {
      case "starship":
        this.#installStarship(ctx);
        break;
      case "hidden":
        this.#installHidden(ctx);
        break;
      case "native":
        this.uninstall(ctx);
        break;
    }
  }

  uninstall(ctx: ExtensionContext, options: { forceLocalCleanup?: boolean } = {}): void {
    const ownedToken = this.#owns(ctx) ? this.#token : undefined;
    if (!ownedToken) return;
    try {
      ctx.ui.setFooter(undefined);
    } catch {
      if (!options.forceLocalCleanup) return;
    }
    this.#clear(ctx, ownedToken);
  }

  forget(): void {
    this.#kind = undefined;
    this.#token = undefined;
    this.#detachRendering();
  }

  #ownsActiveContext(): boolean {
    const ctx = this.#host.activeContext;
    return Boolean(ctx && this.#token && ctxFooterOwner(ctx) === this.#token);
  }

  #owns(ctx: ExtensionContext): boolean {
    return this.#token !== undefined && ctxFooterOwner(ctx) === this.#token;
  }

  #detachRendering(): void {
    this.#requestRender = undefined;
    this.#getExtensionStatuses = noExtensionStatuses;
  }

  #clear(ctx: ExtensionContext, token: symbol): void {
    if (this.#token !== token) return;
    this.#kind = undefined;
    this.#token = undefined;
    if (ctxFooterOwner(ctx) === token) setStatusLineOwnership(ctx, undefined);
    this.#detachRendering();
    this.#host.sessionTimer.stop();
    if (this.#host.lifecycle.isCurrent()) this.#host.project.reconcile(ctx, true);
  }

  #snapshot(ctx: ExtensionContext): FooterBookkeepingSnapshot {
    return {
      token: this.#owns(ctx) ? this.#token : undefined,
      requestRender: this.#requestRender,
      getExtensionStatuses: this.#getExtensionStatuses,
    };
  }

  #resetFailedInstallation(
    ctx: ExtensionContext,
    token: symbol,
    previous: FooterBookkeepingSnapshot,
  ): void {
    const previousStillOwned =
      previous.token !== undefined &&
      this.#token === previous.token &&
      ctxFooterOwner(ctx) === previous.token;
    if (previousStillOwned) {
      this.#requestRender = previous.requestRender;
      this.#getExtensionStatuses = previous.getExtensionStatuses;
      return;
    }
    this.#clear(ctx, token);
    this.#detachRendering();
    this.#host.sessionTimer.stop();
  }

  #claim(ctx: ExtensionContext, kind: InstalledFooterKind, token: symbol): void {
    this.#kind = kind;
    this.#token = token;
    setStatusLineOwnership(ctx, token);
  }

  #installStarship(ctx: ExtensionContext): void {
    if (this.#kind === "starship" && this.#owns(ctx)) return;
    const token = Symbol("zentui-starship-footer");
    const previous = this.#snapshot(ctx);
    const host = this.#host;
    try {
      installFooter(ctx, host.state, () => host.config, {
        setRequestRender: (fn) => {
          this.#requestRender = fn;
        },
        scheduleProjectRefresh: (target) => {
          host.project.schedule(target);
        },
        setExtensionStatusesGetter: (fn) => {
          this.#getExtensionStatuses = fn ?? noExtensionStatuses;
        },
        getLiveContext: () => host.liveContext.get(),
        onDispose: () => {
          this.#clear(ctx, token);
        },
      });
      this.#claim(ctx, "starship", token);
      host.refresh();
      host.sessionTimer.reconcile();
    } catch {
      this.#resetFailedInstallation(ctx, token, previous);
    }
  }

  #installHidden(ctx: ExtensionContext): void {
    if (this.#kind === "hidden" && this.#owns(ctx)) return;
    const token = Symbol("zentui-hidden-footer");
    const previous = this.#snapshot(ctx);
    try {
      installHiddenFooter(ctx, () => {
        this.#clear(ctx, token);
      });
      this.#claim(ctx, "hidden", token);
      this.#detachRendering();
      this.#host.sessionTimer.stop();
    } catch {
      this.#resetFailedInstallation(ctx, token, previous);
    }
  }
}
