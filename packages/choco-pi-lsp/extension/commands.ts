import { readExtensionMode, supportsTuiWidget } from "../clients/extension-mode.ts";
import * as path from "node:path";
import { getFailedLspServerIds, getSessionLanguages } from "../clients/widget-state.ts";
import { selectLspStatus } from "../clients/lsp-status.ts";
import {
  persistPiLensGlobalConfigKeyAsync,
  setRuntimeLensFlagOverride,
} from "../clients/lsp-config.ts";
import { getLSPService, resetLSPService } from "../clients/lsp/index.ts";
import type { ExtensionActivation } from "./activation.ts";
import { registerSessionCommand } from "./session-scope.ts";
import {
  dbg,
  normalizeCommandArgs,
  notifyUi,
  settleAsync,
  snapshotSessionOwner,
} from "./shared.ts";

type CommandCtx = Parameters<
  Parameters<ExtensionActivation["pi"]["registerCommand"]>[1]["handler"]
>[1];

function repaintLspStatusFor(activation: ExtensionActivation, ctx: CommandCtx): void {
  try {
    const ui = ctx.ui;
    if (ui?.setStatus && ui.theme) {
      activation.updateLspStatus((id, text) => {
        ui.setStatus(id, text);
      }, ui.theme);
    }
  } catch (err) {
    dbg(`/lsp status repaint skipped: ${String(err)}`);
  }
}

async function enableLsp(activation: ExtensionActivation, ctx: CommandCtx): Promise<void> {
  const isOwner = snapshotSessionOwner(activation.activationState);
  setRuntimeLensFlagOverride("no-lsp", false);
  const persisted = await persistPiLensGlobalConfigKeyAsync("lsp.enabled", true);
  if (!isOwner()) return;
  repaintLspStatusFor(activation, ctx);
  notifyUi(
    ctx,
    persisted
      ? "LSP enabled. Servers warm lazily on the next edit or LSP tool call (persisted as lsp.enabled=true)."
      : "LSP enabled for this session — persisting lsp.enabled to ~/.choco-pi-lsp/config.json failed.",
    "info",
  );
}

async function disableLsp(activation: ExtensionActivation, ctx: CommandCtx): Promise<void> {
  const isOwner = snapshotSessionOwner(activation.activationState);
  setRuntimeLensFlagOverride("no-lsp", true);
  resetLSPService({ fast: true, reason: "user_lsp_off" });
  const persisted = await persistPiLensGlobalConfigKeyAsync("lsp.enabled", false);
  if (!isOwner()) return;
  repaintLspStatusFor(activation, ctx);
  notifyUi(
    ctx,
    persisted
      ? "LSP disabled — language servers stopped; lsp_diagnostics/lsp_navigation report disabled. Run /lsp on to re-enable (persisted as lsp.enabled=false)."
      : "LSP disabled for this session — persisting lsp.enabled to ~/.choco-pi-lsp/config.json failed.",
    "warning",
  );
}

function lspServerStatusDetail(): string {
  const { activeIds, failedIds } = selectLspStatus(
    getLSPService().getAliveServerIds(),
    getFailedLspServerIds(),
    getSessionLanguages(),
  );
  const active =
    activeIds.length > 0
      ? `LSP Active: ${activeIds.join(", ")}`
      : "LSP Inactive (no server running for this session yet)";
  return failedIds.length > 0 ? `${active} · LSP Failed: ${failedIds.join(", ")}` : active;
}

function reportLspStatus(activation: ExtensionActivation, ctx: CommandCtx): void {
  const disabled = activation.getLensFlag("no-lsp") === true;
  const detail = disabled
    ? "language servers are not started and LSP tools report disabled"
    : lspServerStatusDetail();
  notifyUi(
    ctx,
    `LSP usage: ${disabled ? "off" : "on"} — ${detail}. Use /lsp on|off to change.`,
    "info",
  );
}

async function handleLspCommand(
  activation: ExtensionActivation,
  args: string,
  ctx: CommandCtx,
): Promise<void> {
  const [subcommand] = normalizeCommandArgs(args);
  if (subcommand === "on") {
    await enableLsp(activation, ctx);
    return;
  }
  if (subcommand === "off") {
    await disableLsp(activation, ctx);
    return;
  }
  if (subcommand === undefined || subcommand === "status") {
    reportLspStatus(activation, ctx);
    return;
  }
  notifyUi(ctx, "Usage: /lsp on|off|status", "warning");
}

function toggleLensWidget(activation: ExtensionActivation, ctx: CommandCtx): void {
  const { activationState } = activation;
  const nextVisible = !activationState.lensWidgetVisible;
  const mode = readExtensionMode(ctx);
  if (nextVisible && !supportsTuiWidget(mode)) {
    notifyUi(
      ctx,
      `choco-pi-lsp widget needs an interactive TUI — unavailable in "${mode}" mode.`,
      "warning",
    );
    return;
  }
  const changed = nextVisible
    ? activation.mountLensWidget(ctx.ui, mode)
    : activation.unmountLensWidget(ctx.ui);
  if (!changed) {
    notifyUi(ctx, "choco-pi-lsp widget is not supported by this pi version.", "warning");
    return;
  }

  activationState.lensWidgetVisible = nextVisible;
  notifyUi(
    ctx,
    activationState.lensWidgetVisible
      ? "choco-pi-lsp widget shown. Run /lens-widget-toggle to hide it."
      : "choco-pi-lsp widget hidden. Run /lens-widget-toggle to show it.",
    "info",
  );
}

export function registerToggleCommands(activation: ExtensionActivation): void {
  const { pi, activationState } = activation;

  registerSessionCommand(pi, "lens-toggle", {
    description: "Toggle choco-pi-lsp on/off for the current session. Usage: /lens-toggle",
    handler: (_args, ctx) =>
      settleAsync(() => {
        activationState.lensEnabled = !activationState.lensEnabled;
        notifyUi(
          ctx,
          activationState.lensEnabled
            ? "choco-pi-lsp enabled for this session."
            : "choco-pi-lsp disabled for this session. Run /lens-toggle again to resume.",
          activationState.lensEnabled ? "info" : "warning",
        );
      }),
  });

  registerSessionCommand(pi, "lsp", {
    description:
      "Turn choco-pi-lsp LSP usage on or off at runtime, or show its state. Usage: /lsp on|off|status",
    handler: (args, ctx) => handleLspCommand(activation, args, ctx),
  });

  registerSessionCommand(pi, "lens-context-toggle", {
    description:
      "Toggle automatic context injection on/off for the current session (tools/LSP/read-guard/formatting stay active). Usage: /lens-context-toggle",
    handler: (_args, ctx) =>
      settleAsync(() => {
        activationState.contextInjectionEnabled = !activationState.contextInjectionEnabled;
        notifyUi(
          ctx,
          activationState.contextInjectionEnabled
            ? "choco-pi-lsp context injection enabled — findings will be added to the next turn."
            : "choco-pi-lsp context injection disabled — findings are still cached (diagnostics_report, /lens-health) but not added to model context.",
          activationState.contextInjectionEnabled ? "info" : "warning",
        );
      }),
  });

  registerSessionCommand(pi, "lens-widget-toggle", {
    description:
      "Show or hide the choco-pi-lsp diagnostics widget below the editor. Usage: /lens-widget-toggle",
    handler: (_args, ctx) =>
      settleAsync(() => {
        toggleLensWidget(activation, ctx);
      }),
  });
}

export function registerReadGuardCommands(activation: ExtensionActivation): void {
  const { pi, runtime } = activation;
  registerSessionCommand(pi, "lens-allow-edit", {
    description: "Allow one edit to a file without a prior read. Usage: /lens-allow-edit <path>",
    handler: (args, ctx) =>
      settleAsync(() => {
        const [rawTarget] = normalizeCommandArgs(args);
        if (!rawTarget) {
          notifyUi(ctx, "Usage: /lens-allow-edit <path>", "warning");
          return;
        }

        const targetPath = path.isAbsolute(rawTarget)
          ? rawTarget
          : path.resolve(ctx.cwd ?? runtime.projectRoot, rawTarget);
        runtime.readGuard.addExemption(targetPath);
        notifyUi(ctx, `Read guard override armed for next edit: ${targetPath}`, "info");
      }),
  });
}
