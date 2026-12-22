import type { ExtensionCommandContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import {
  blockedReason,
  restoreGitSnapshot,
  type GitSnapshot,
  type RestoreOutcome,
} from "./git-snapshot.ts";

export type RollbackHost = Pick<ExtensionCommandContext, "cwd" | "navigateTree"> & {
  ui?: Pick<ExtensionUIContext, "notify">;
};

export type SnapshotRestorer = (
  cwd: string,
  target: GitSnapshot,
  safety: GitSnapshot,
  keep?: readonly string[],
) => Promise<RestoreOutcome>;

function notifyKeptRepositories(host: RollbackHost, repositories: readonly string[]): void {
  if (repositories.length === 0) return;
  host.ui?.notify(
    `Nested Git repositories are not rolled back and were left in place: ${repositories.join(", ")}`,
    "warning",
  );
}

export async function restoreTurn(
  host: RollbackHost,
  target: GitSnapshot,
  conversationTargetId: string,
  safety: GitSnapshot,
  restore: SnapshotRestorer = restoreGitSnapshot,
): Promise<void> {
  const outcome = await restore(host.cwd, target, safety);
  try {
    const navigation = await host.navigateTree(conversationTargetId, { summarize: false });
    if (navigation.cancelled) throw new Error("Conversation rewind was cancelled.");
  } catch (error) {
    try {
      await restore(host.cwd, safety, target, [...outcome.keptFiles, ...outcome.keptRepositories]);
    } catch (rollbackError) {
      throw new AggregateError(
        [error, rollbackError],
        `Conversation rewind failed and the files could not be put back: ${blockedReason(rollbackError)}`,
      );
    }
    throw error;
  }
  notifyKeptRepositories(host, outcome.keptRepositories);
}
