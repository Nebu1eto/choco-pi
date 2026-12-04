import type { ExtensionContext, KeybindingsManager } from "@earendil-works/pi-coding-agent";
import type { EditorTheme, TUI } from "@earendil-works/pi-tui";
import type { PolishedTuiConfig } from "./config.ts";
import {
  type EditorTransferFailureReason,
  replaceEditorComponentWithExpandedText,
} from "./editor-transfer.ts";
import type { MinimalistEditorMetadata } from "./minimalist-editor.ts";
import type { ProjectRefreshController } from "./project-refresh-controller.ts";
import type { SessionLifecycle } from "./session-lifecycle.ts";
import type { AgentTimer } from "./ui-timers.ts";
import {
  type EditorMeta,
  PolishedEditor,
  selectionClipboard,
  WrappedPolishedEditor,
} from "./ui.ts";

const ZENTUI_EDITOR_FACTORY = Symbol.for("pi-zentui.editor-factory");
const ZENTUI_EDITOR_BASE_FACTORY = Symbol.for("pi-zentui.editor-base-factory");
const ZENTUI_EDITOR_OWNER = Symbol.for("pi-zentui.editor-owner");

const RELOAD = "reload Pi to apply this change";

const EDITOR_TRANSFER_FAILURE_MESSAGES = {
  "unsupported-transfer-api": `this Pi version cannot safely transfer expanded editor text; ${RELOAD}`,
  "editor-factory-snapshot-failed": `the current editor factory could not be read safely; ${RELOAD}`,
  "editor-text-snapshot-failed": `expanded editor text could not be read safely; ${RELOAD}`,
  "editor-text-preparation-failed": `expanded editor text could not be prepared safely; ${RELOAD}`,
  "editor-replacement-failed-with-rollback":
    "the editor replacement failed; the previous factory was reapplied, but editor instance identity is not guaranteed",
  "editor-replacement-rollback-failed":
    "the editor replacement and previous-factory rollback both failed; reload Pi before editing",
} as const satisfies Record<EditorTransferFailureReason, string>;

const OBSERVE_FAILURE = `the current editor factory could not be observed safely; ${RELOAD}`;
const RECONCILE_FAILURE = `the editor could not be reconciled safely; ${RELOAD}`;

export type EditorFactory = NonNullable<
  Parameters<ExtensionContext["ui"]["setEditorComponent"]>[0]
>;

type ZentuiEditorFactory = EditorFactory & {
  [ZENTUI_EDITOR_FACTORY]?: true;
  [ZENTUI_EDITOR_BASE_FACTORY]?: EditorFactory;
  [ZENTUI_EDITOR_OWNER]?: symbol;
};

export type EditorChangeResult = { ok: true } | { ok: false; reason: string };

type EditorInstallMode = "none" | "standalone" | "wrapper";

type ObservedEditor = { known: true; factory: EditorFactory | undefined } | { known: false };

export type EditorReconcileOptions = { allowStaleZentui?: boolean };

export type EditorOwnershipHost = {
  readonly lifecycle: SessionLifecycle;
  readonly activeContext: ExtensionContext | undefined;
  readonly config: PolishedTuiConfig;
  readonly agentTimer: Pick<AgentTimer, "setDecorationActive">;
  readonly project: Pick<ProjectRefreshController, "reconcile">;
  editorEnabled(): boolean;
  getThinkingLevel(): string;
  editorModelMeta(ctx: ExtensionContext): EditorMeta;
  minimalistMetadata(ctx: ExtensionContext): MinimalistEditorMetadata;
};

const OK: EditorChangeResult = { ok: true };

function zentuiEditorMarks(factory: EditorFactory | undefined): ZentuiEditorFactory | undefined {
  return factory;
}

function isZentuiEditorFactory(factory: EditorFactory | undefined): boolean {
  return Boolean(zentuiEditorMarks(factory)?.[ZENTUI_EDITOR_FACTORY]);
}

function getZentuiEditorBaseFactory(factory: EditorFactory | undefined): EditorFactory | undefined {
  return zentuiEditorMarks(factory)?.[ZENTUI_EDITOR_BASE_FACTORY];
}

function observeEditorFactory(ctx: ExtensionContext): ObservedEditor {
  try {
    return { known: true, factory: ctx.ui.getEditorComponent() };
  } catch {
    return { known: false };
  }
}

function replaceEditor(
  ctx: ExtensionContext,
  factory: EditorFactory | undefined,
): EditorChangeResult {
  const result = replaceEditorComponentWithExpandedText(ctx.ui, factory);
  return result.ok
    ? result
    : { ok: false, reason: EDITOR_TRANSFER_FAILURE_MESSAGES[result.reason] };
}

export class EditorOwnership {
  readonly #host: EditorOwnershipHost;
  readonly #ownerToken = Symbol("zentui-editor-owner");
  #installed = false;
  #mode: EditorInstallMode = "none";
  #installedFactory: EditorFactory | undefined;
  #wrappedFactory: EditorFactory | undefined;
  #requestRender: (() => void) | undefined;

  constructor(host: EditorOwnershipHost) {
    this.#host = host;
  }

  get requestRender(): (() => void) | undefined {
    return this.#requestRender;
  }

  forgetRenderRequest(): void {
    this.#requestRender = undefined;
  }

  isOwned(factory: EditorFactory | undefined): boolean {
    return zentuiEditorMarks(factory)?.[ZENTUI_EDITOR_OWNER] === this.#ownerToken;
  }

  ownsInstalled(): boolean {
    const ctx = this.#host.activeContext;
    if (!this.#host.lifecycle.isCurrent() || !this.#installed || !this.#installedFactory || !ctx) {
      return false;
    }
    try {
      return (
        this.isOwned(this.#installedFactory) &&
        ctx.ui.getEditorComponent() === this.#installedFactory
      );
    } catch {
      return false;
    }
  }

  clear(): void {
    this.#host.agentTimer.setDecorationActive(false);
    this.#requestRender = undefined;
    this.#wrappedFactory = undefined;
    this.#installedFactory = undefined;
    this.#mode = "none";
    this.#installed = false;
  }

  reconcileIfDisowned(ctx: ExtensionContext): void {
    if (this.#installed && !this.ownsInstalled()) this.#reconcileObserved(ctx);
  }

  syncWithHost(ctx: ExtensionContext): "unknown" | "unchanged" | "changed" {
    const observed = observeEditorFactory(ctx);
    if (!observed.known) return "unknown";
    if (observed.factory === this.#installedFactory) return "unchanged";
    if (!observed.factory || !this.isOwned(observed.factory)) this.clear();
    else this.#track(observed.factory);
    return "changed";
  }

  reconcile(
    ctx: ExtensionContext,
    options: EditorReconcileOptions = {},
  ): EditorChangeResult | undefined {
    try {
      return this.#host.editorEnabled()
        ? this.#reconcileEnabled(ctx, options)
        : this.#reconcileDisabled(ctx);
    } catch {
      return { ok: false, reason: RECONCILE_FAILURE };
    }
  }

  uninstall(ctx: ExtensionContext, options: EditorReconcileOptions = {}): EditorChangeResult {
    const observed = observeEditorFactory(ctx);
    if (!observed.known) return { ok: false, reason: OBSERVE_FAILURE };
    const currentFactory = observed.factory;
    const releasable =
      currentFactory !== undefined &&
      isZentuiEditorFactory(currentFactory) &&
      (this.isOwned(currentFactory) || options.allowStaleZentui === true);
    if (!releasable) {
      this.clear();
      return OK;
    }
    const replacement = replaceEditor(ctx, this.#restoreTarget(currentFactory));
    if (!replacement.ok) return replacement;
    this.clear();
    return OK;
  }

  releaseForShutdown(ctx: ExtensionContext): boolean {
    try {
      this.#restoreOwnedFactory(ctx);
      return this.#retainObservedFactory(ctx);
    } catch {
      return false;
    }
  }

  #track(factory: EditorFactory): void {
    if (!this.isOwned(factory)) return;
    const baseFactory = getZentuiEditorBaseFactory(factory);
    this.#wrappedFactory = baseFactory;
    this.#installedFactory = factory;
    this.#mode = baseFactory ? "wrapper" : "standalone";
    this.#installed = true;
  }

  #reconcileObserved(ctx: ExtensionContext): void {
    const observed = observeEditorFactory(ctx);
    if (!observed.known) return;
    if (observed.factory && this.isOwned(observed.factory)) {
      this.#track(observed.factory);
      return;
    }
    this.clear();
    this.#host.project.reconcile(ctx);
  }

  #restoreTarget(currentFactory: EditorFactory): EditorFactory | undefined {
    const wrapped = this.#mode === "wrapper" ? this.#wrappedFactory : undefined;
    return getZentuiEditorBaseFactory(currentFactory) ?? wrapped;
  }

  #reconcileEnabled(
    ctx: ExtensionContext,
    options: EditorReconcileOptions,
  ): EditorChangeResult | undefined {
    const currentFactory = ctx.ui.getEditorComponent();
    const staleZentui = isZentuiEditorFactory(currentFactory) && !this.isOwned(currentFactory);
    if (staleZentui && !options.allowStaleZentui) {
      this.clear();
      return undefined;
    }
    if (!this.#installed || !this.isOwned(currentFactory)) return this.#install(ctx);
    return undefined;
  }

  #reconcileDisabled(ctx: ExtensionContext): EditorChangeResult | undefined {
    const currentFactory = ctx.ui.getEditorComponent();
    if (this.#installed || this.isOwned(currentFactory)) return this.uninstall(ctx);
    return undefined;
  }

  #install(ctx: ExtensionContext): EditorChangeResult {
    const currentFactory = ctx.ui.getEditorComponent();
    if (currentFactory && currentFactory === this.#installedFactory) {
      this.#installed = true;
      return OK;
    }

    const foreignFactory =
      currentFactory && !isZentuiEditorFactory(currentFactory) ? currentFactory : undefined;
    const baseFactory = getZentuiEditorBaseFactory(currentFactory) ?? foreignFactory;
    const nextFactory = this.#createFactory(ctx, baseFactory);
    const replacement = replaceEditor(ctx, nextFactory);
    if (!replacement.ok) return replacement;

    this.#track(nextFactory);
    return OK;
  }

  #restoreOwnedFactory(ctx: ExtensionContext): void {
    const before = observeEditorFactory(ctx);
    if (!before.known) return;
    const currentFactory = before.factory;
    if (currentFactory && this.isOwned(currentFactory)) {
      replaceEditor(ctx, this.#restoreTarget(currentFactory));
    }
  }

  #retainObservedFactory(ctx: ExtensionContext): boolean {
    const after = observeEditorFactory(ctx);
    if (!after.known || !after.factory || !this.isOwned(after.factory)) return false;
    this.#track(after.factory);
    return true;
  }

  #createFactory(
    ctx: ExtensionContext,
    baseFactory: EditorFactory | undefined,
  ): ZentuiEditorFactory {
    const host = this.#host;
    const sessionTheme = ctx.ui.theme;
    const getConfig = () => host.config;
    const getModelMeta = () => host.editorModelMeta(ctx);
    const getThinkingLevel = () => host.getThinkingLevel();
    const getMinimalistMetadata = () => host.minimalistMetadata(ctx);
    const onDecorationChange = (active: boolean) => {
      host.agentTimer.setDecorationActive(active);
    };
    const build = (tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) => {
      this.#requestRender = () => {
        tui.requestRender();
      };
      if (!baseFactory) {
        return new PolishedEditor(
          tui,
          theme,
          keybindings,
          sessionTheme,
          getConfig,
          getModelMeta,
          getThinkingLevel,
          getMinimalistMetadata,
          onDecorationChange,
        );
      }
      return new WrappedPolishedEditor(
        baseFactory(tui, theme, keybindings),
        sessionTheme,
        getConfig,
        getModelMeta,
        getThinkingLevel,
        getMinimalistMetadata,
        onDecorationChange,
        selectionClipboard(tui),
      );
    };
    const marks = {
      [ZENTUI_EDITOR_FACTORY]: true as const,
      [ZENTUI_EDITOR_OWNER]: this.#ownerToken,
    };
    return baseFactory
      ? Object.assign(build, marks, { [ZENTUI_EDITOR_BASE_FACTORY]: baseFactory })
      : Object.assign(build, marks);
  }
}
