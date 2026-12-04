import { isFunction, isRuntimeRecord, type RuntimeValue } from "./lib/runtime-values.ts";
import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionWidgetOptions,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type Component, type TUI } from "@earendil-works/pi-tui";

const LSP_STATUS_KEY = "choco-pi-lsp";
const LSP_WIDGET_KEY = "choco-pi-lsp";
const INSTALLATION = Symbol.for("choco-pi.choco-pi-lsp-visibility");

type Ui = ExtensionContext["ui"];
type WidgetFactory = (tui: TUI, theme: Theme) => Component & { dispose?(): void };
type WidgetContent = string[] | WidgetFactory | undefined;
type LspWidget = { content: WidgetContent; options: ExtensionWidgetOptions | undefined };

type Installation = {
  reset(): void;
};

function isInstallation(value: RuntimeValue): value is Installation {
  return isRuntimeRecord(value) && isFunction(value.reset);
}

function installationOf(ui: Ui): Installation | undefined {
  const installed: unknown = Object.getOwnPropertyDescriptor(ui, INSTALLATION)?.value;
  return isInstallation(installed) ? installed : undefined;
}

function forwardWidget(
  setWidget: Ui["setWidget"],
  key: string,
  content: WidgetContent,
  options: ExtensionWidgetOptions | undefined,
): void {
  if (isFunction(content)) setWidget(key, content, options);
  else setWidget(key, content, options);
}

function isLspActive(status: string | undefined): boolean {
  return status !== undefined && /\bLSP Active(?=\s|:|\()/.test(stripTerminalSequences(status));
}

function isLspInactive(status: string | undefined): boolean {
  return status !== undefined && /\bLSP Inactive\b/.test(stripTerminalSequences(status));
}

export function installChocoPiLspVisibility(ui: Ui): Installation {
  const installed = installationOf(ui);
  if (installed) {
    installed.reset();
    return installed;
  }

  const originalSetStatus = ui.setStatus.bind(ui);
  const originalSetWidget: Ui["setWidget"] = ui.setWidget.bind(ui);
  let active = false;
  let lspWidget: LspWidget | undefined;

  const setLspWidgetVisibility = (): void => {
    if (active && lspWidget) {
      forwardWidget(originalSetWidget, LSP_WIDGET_KEY, lspWidget.content, lspWidget.options);
    } else {
      originalSetWidget(LSP_WIDGET_KEY, undefined);
    }
  };

  ui.setStatus = (key, status) => {
    if (key !== LSP_STATUS_KEY) {
      originalSetStatus(key, status);
      return;
    }

    active = isLspActive(status);
    originalSetStatus(key, isLspInactive(status) ? undefined : status);
    setLspWidgetVisibility();
  };

  ui.setWidget = (key: string, content: WidgetContent, options?: ExtensionWidgetOptions) => {
    if (key !== LSP_WIDGET_KEY) {
      forwardWidget(originalSetWidget, key, content, options);
      return;
    }

    lspWidget = content === undefined ? undefined : { content, options };
    setLspWidgetVisibility();
  };

  const installation: Installation = {
    reset: () => {
      active = false;
      lspWidget = undefined;
      originalSetStatus(LSP_STATUS_KEY, undefined);
      originalSetWidget(LSP_WIDGET_KEY, undefined);
    },
  };
  Object.defineProperty(ui, INSTALLATION, { value: installation });
  return installation;
}

export default function chocoPiLspVisibility(pi: ExtensionAPI): void {
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode === "tui") installChocoPiLspVisibility(ctx.ui);
  });
}
