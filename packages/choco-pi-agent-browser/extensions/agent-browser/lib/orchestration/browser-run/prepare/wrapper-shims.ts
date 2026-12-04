import type { SessionArtifactManifest } from "../../../results/contracts.ts";
import { getPersistentSessionArtifactStore } from "../session-state.ts";
import type { AgentBrowserToolResult, PrepareBrowserRunResult } from "../types.ts";
import { tryDirectAnchorDownload } from "./direct-anchor-download.ts";
import { tryNetworkRequestsPageFilter } from "./network-page-filter.ts";
import { isRestoreDisabled, type PreparedCommandContext } from "./prepare-scope.ts";
import { tryContainerScroll, tryPageScrollTo } from "./scroll-shims.ts";
import { trySnapshotFilter } from "./snapshot-filter.ts";

function buildShimOptions({ command, prep }: PreparedCommandContext) {
  const { executionPlan, scope } = prep;
  return {
    commandTokens: command.commandTokens,
    compatibilityWorkaround: command.compatibilityWorkaround,
    cwd: scope.options.cwd,
    effectiveArgs: command.redactedEffectiveArgs,
    managedSessionRestoreDisabled: () => isRestoreDisabled(prep),
    redactedArgs: scope.fields.redactedArgs,
    sessionMode: scope.sessionMode,
    namespace: executionPlan.namespace,
    sessionName: executionPlan.sessionName,
    signal: scope.options.signal,
    usedImplicitSession: executionPlan.usedImplicitSession,
  };
}

function earlyShimResult(
  context: PreparedCommandContext,
  result: AgentBrowserToolResult,
): PrepareBrowserRunResult {
  return { kind: "early-result", statePatch: context.command.statePatch, result };
}

function earlyArtifactShimResult(
  context: PreparedCommandContext,
  shim: { artifactManifest?: SessionArtifactManifest; result: AgentBrowserToolResult },
): PrepareBrowserRunResult {
  const { statePatch } = context.command;
  return {
    kind: "early-result",
    statePatch: {
      ...statePatch,
      artifactManifest: shim.artifactManifest ?? statePatch.artifactManifest,
    },
    result: shim.result,
  };
}

async function trySnapshotFilterShim(
  context: PreparedCommandContext,
): Promise<PrepareBrowserRunResult | undefined> {
  const { prep } = context;
  const { options } = prep.scope;
  const snapshotFilter = await trySnapshotFilter({
    ...buildShimOptions(context),
    artifactManifest: options.state.artifactManifest,
    persistentArtifactStore: getPersistentSessionArtifactStore(options.ctx),
    previousRefSnapshot: prep.priorRefSnapshotState,
    sessionStateKey: prep.sessionStateKey,
    sessionPageState: options.state.sessionPageState,
    sessionPageStateUpdate: options.sessionPageStateUpdate,
  });
  return snapshotFilter ? earlyArtifactShimResult(context, snapshotFilter) : undefined;
}

async function tryScrollShims(
  context: PreparedCommandContext,
): Promise<PrepareBrowserRunResult | undefined> {
  if (context.prep.executionPlan.startupScopedFlags.length > 0) return undefined;
  const containerScroll = await tryContainerScroll(buildShimOptions(context));
  if (containerScroll) return earlyShimResult(context, containerScroll);
  const pageScrollTo = await tryPageScrollTo(buildShimOptions(context));
  return pageScrollTo ? earlyShimResult(context, pageScrollTo) : undefined;
}

export async function runWrapperShims(
  context: PreparedCommandContext,
): Promise<PrepareBrowserRunResult | undefined> {
  const snapshotFilter = await trySnapshotFilterShim(context);
  if (snapshotFilter) return snapshotFilter;
  const networkRequestsPageFilter = await tryNetworkRequestsPageFilter(buildShimOptions(context));
  if (networkRequestsPageFilter) return earlyShimResult(context, networkRequestsPageFilter);
  const scroll = await tryScrollShims(context);
  if (scroll) return scroll;
  const directAnchorDownload = await tryDirectAnchorDownload({
    ...buildShimOptions(context),
    artifactManifest: context.prep.scope.options.state.artifactManifest,
  });
  return directAnchorDownload ? earlyArtifactShimResult(context, directAnchorDownload) : undefined;
}
