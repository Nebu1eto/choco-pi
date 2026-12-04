import {
  buildOwnedManagedSessionRestoreContext,
  type ManagedSessionRestoreState,
  withOwnedManagedSessionContext,
} from "../../managed-session-restore.ts";
import { collectElectronManagedSessionTarget } from "../browser-run/diagnostics.ts";
import {
  acquireOwnedManagedSessionDaemonPolicy,
  getRunningHeadedAutosavePolicyChangeError,
} from "../browser-run/managed-session-daemon-policy.ts";
import type { ElectronManagedSessionTarget } from "../browser-run/types.ts";

export class ElectronManagedSessionPolicyError extends Error {}

interface ElectronManagedSessionScope {
  cwd: string;
  headedManagedAutosaveDisabled?: boolean;
  headedManagedAutosaveInterval?: string;
  namespace?: string;
  restoreState: ManagedSessionRestoreState;
  sessionName: string;
  signal?: AbortSignal;
}

interface ElectronManagedSessionPolicyOptions extends ElectronManagedSessionScope {
  args: string[];
}

type ManagedSessionDaemonPolicy = Awaited<
  ReturnType<typeof acquireOwnedManagedSessionDaemonPolicy>
>;
type OwnedManagedSessionRestoreContext = NonNullable<
  Awaited<ReturnType<typeof buildOwnedManagedSessionRestoreContext>>
>;

async function buildElectronManagedSessionContext(
  options: ElectronManagedSessionPolicyOptions,
): Promise<OwnedManagedSessionRestoreContext> {
  const autosavePolicyChangeError = getRunningHeadedAutosavePolicyChangeError(
    options.headedManagedAutosaveInterval,
  );
  if (autosavePolicyChangeError)
    throw new ElectronManagedSessionPolicyError(autosavePolicyChangeError);
  const context = await buildOwnedManagedSessionRestoreContext({
    args: [
      "--namespace",
      options.namespace ?? "",
      "--session",
      options.sessionName,
      ...options.args,
    ],
    cwd: options.cwd,
    headedManagedAutosaveDisabled: options.headedManagedAutosaveDisabled,
    headedManagedAutosaveInterval: options.headedManagedAutosaveInterval,
    managedSessionName: options.sessionName,
    namespace: options.namespace,
    restoreState: options.restoreState,
  });
  if (!context)
    throw new ElectronManagedSessionPolicyError(
      "Electron helper could not establish wrapper ownership for its managed session.",
    );
  return context;
}

async function acquireElectronManagedSessionPolicy(
  context: OwnedManagedSessionRestoreContext,
  signal: AbortSignal | undefined,
): Promise<ManagedSessionDaemonPolicy> {
  try {
    return await acquireOwnedManagedSessionDaemonPolicy({ context, signal });
  } catch (error) {
    throw new ElectronManagedSessionPolicyError(
      error instanceof Error ? error.message : String(error),
      { cause: error },
    );
  }
}

function assertElectronManagedSessionPolicyHeld(
  policy: ManagedSessionDaemonPolicy,
  signal: AbortSignal | undefined,
): void {
  if (policy.error) throw new ElectronManagedSessionPolicyError(policy.error);
  if (policy.lock) return;
  throw new ElectronManagedSessionPolicyError(
    signal?.aborted
      ? "Electron helper was aborted."
      : "Electron helper could not acquire managed-session policy coordination.",
  );
}

export async function withOwnedElectronManagedSessionPolicy<T>(
  options: ElectronManagedSessionPolicyOptions,
  run: () => Promise<T>,
): Promise<T> {
  const context = await buildElectronManagedSessionContext(options);
  const policy = await acquireElectronManagedSessionPolicy(context, options.signal);
  try {
    assertElectronManagedSessionPolicyHeld(policy, options.signal);
    return await withOwnedManagedSessionContext(context, run);
  } finally {
    await policy.lock?.release();
  }
}

export async function collectOwnedElectronManagedSessionTarget(
  options: ElectronManagedSessionScope & { timeoutMs?: number },
): Promise<ElectronManagedSessionTarget> {
  try {
    const target = (await withOwnedElectronManagedSessionPolicy(
      { ...options, args: ["get", "url"] },
      async () =>
        collectElectronManagedSessionTarget({
          allowManagedSessionTarget: true,
          cwd: options.cwd,
          namespace: options.namespace,
          sessionName: options.sessionName,
          signal: options.signal,
          timeoutMs: options.timeoutMs,
        }),
    )) ?? { sessionName: options.sessionName };
    return { ...target, namespace: options.namespace };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : String(error),
      namespace: options.namespace,
      sessionName: options.sessionName,
    };
  }
}
