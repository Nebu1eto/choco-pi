import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
  PROCESS_SHELL_MANAGER_SLOT,
  ShellsActivation,
  type ShellsExtensionOptions,
} from "./shells-activation.ts";

export {
  buildCompletionDetails,
  buildReminderDetails,
  renderShellCompletion,
  renderShellReminder,
  type ShellCompletionDetails,
  type ShellNotificationTheme,
  shellReminderContent,
  type ShellReminderDetails,
} from "./shell-notifications.ts";
export type { ShellsExtensionOptions } from "./shells-activation.ts";

export function createShellsExtension(
  options: ShellsExtensionOptions = {},
): (pi: ExtensionAPI) => void {
  return (pi) => {
    activateShells(pi, options);
  };
}

export default function shellsExtension(pi: ExtensionAPI): void {
  activateShells(pi, {});
}

function activateShells(pi: ExtensionAPI, options: ShellsExtensionOptions): void {
  new ShellsActivation(pi, options, PROCESS_SHELL_MANAGER_SLOT).register();
}
