import {
  extractRefSnapshotFromData,
  type SessionRefSnapshot,
  type SessionTabTarget,
} from "../../../session-page-state.ts";
import { getGuardedRefUsage, runSessionCommandData } from "../session-state.ts";
import type { StaleRefPreflight } from "../types.ts";

function describeRef(refSnapshot: SessionRefSnapshot | undefined, refId: string): string {
  const ref = refSnapshot?.refs?.[refId];
  return ref ? `${ref.role} ${JSON.stringify(ref.name)}` : "not present";
}

function getSamePageFreshnessPreflightFailure(options: {
  currentSnapshot: SessionRefSnapshot;
  previousSnapshot: SessionRefSnapshot;
  refIds: string[];
}): { message: string; refIds: string[] } | undefined {
  const { refIds } = options;
  if (refIds.length === 0) return undefined;
  const previousUrl = options.previousSnapshot.target?.url;
  const currentUrl = options.currentSnapshot.target?.url;
  if (!previousUrl || !currentUrl || previousUrl !== currentUrl || currentUrl === "about:blank")
    return undefined;
  const mismatchedRefs = refIds.filter((refId) => {
    const previous = options.previousSnapshot.refs?.[refId];
    const current = options.currentSnapshot.refs?.[refId];
    if (!options.currentSnapshot.refIds.includes(refId)) return true;
    if (!previous || !current) return previous !== current;
    return previous.role !== current.role || previous.name !== current.name;
  });
  if (mismatchedRefs.length === 0) return undefined;
  const refText = mismatchedRefs.map((refId) => `@${refId}`).join(", ");
  const evidence = mismatchedRefs
    .map(
      (refId) =>
        `@${refId}: previous ${describeRef(options.previousSnapshot, refId)}, current ${describeRef(options.currentSnapshot, refId)}`,
    )
    .join("; ");
  return {
    message: `Ref ${refText} no longer matches the latest same-page snapshot. The page likely rerendered after the previous snapshot; run snapshot -i and retry with current refs. Evidence: ${evidence}.`,
    refIds: mismatchedRefs,
  };
}

export async function collectSamePageRefFreshnessPreflight(options: {
  commandTokens: string[];
  cwd: string;
  currentTarget?: SessionTabTarget;
  stdin?: string;
  previousSnapshot?: SessionRefSnapshot;
  namespace?: string;
  sessionName?: string;
  signal?: AbortSignal;
}): Promise<StaleRefPreflight | undefined> {
  const refIds = [...new Set(getGuardedRefUsage(options.commandTokens, options.stdin))];
  if (!options.previousSnapshot || !options.sessionName || refIds.length === 0) return undefined;
  const previousUrl = options.previousSnapshot.target?.url;
  const currentTargetUrl = options.currentTarget?.url;
  if (
    currentTargetUrl === "about:blank" ||
    (previousUrl && currentTargetUrl && previousUrl !== currentTargetUrl)
  )
    return undefined;
  const snapshotData = await runSessionCommandData({
    args: ["snapshot", "-i"],
    cwd: options.cwd,
    namespace: options.namespace,
    sessionName: options.sessionName,
    signal: options.signal,
  });
  const currentSnapshot = extractRefSnapshotFromData(snapshotData);
  if (!currentSnapshot) return undefined;
  const snapshotWithTarget = {
    ...currentSnapshot,
    target: currentSnapshot.target ?? options.currentTarget,
  };
  const mismatch = getSamePageFreshnessPreflightFailure({
    currentSnapshot: snapshotWithTarget,
    previousSnapshot: options.previousSnapshot,
    refIds,
  });
  if (!mismatch) return undefined;
  return { message: mismatch.message, refIds: mismatch.refIds, snapshot: snapshotWithTarget };
}
