import type { ChildProcess } from "node:child_process";

import type { ElectronLaunchRecord } from "../../electron/launch.ts";
import type { CompiledAgentBrowserElectron } from "../../input-modes/types.ts";
import type { ManagedSessionRestoreState } from "../../managed-session-restore.ts";
import type { SessionPageState } from "../../session-page-state.ts";
import type { OwnedManagedSessionReference } from "../browser-run/types.ts";

export interface ElectronHostInputOptions {
  attachedSessionKeys: ReadonlySet<string>;
  compiledElectron?: CompiledAgentBrowserElectron;
  cwd: string;
  electronChildProcesses: Map<string, ChildProcess>;
  electronLaunchRecords: Map<string, ElectronLaunchRecord>;
  implicitSessionCloseTimeoutMs: number;
  managedSessionActive: boolean;
  managedSessionName: string;
  managedSessionNamespace?: string;
  managedSessionRestoreState: ManagedSessionRestoreState;
  ownedManagedSessions: ReadonlyMap<string, OwnedManagedSessionReference>;
  ownerSessionId: string | undefined;
  redactedCompiledElectron?: CompiledAgentBrowserElectron;
  sessionPageState: SessionPageState;
  signal?: AbortSignal;
}

export type ElectronHostAction<Action extends CompiledAgentBrowserElectron["action"]> = Extract<
  CompiledAgentBrowserElectron,
  { action: Action }
>;

export function getDisplayedCompiledElectron(
  options: ElectronHostInputOptions,
  compiledElectron: CompiledAgentBrowserElectron,
): CompiledAgentBrowserElectron {
  return options.redactedCompiledElectron ?? compiledElectron;
}
