import type { ElectronLaunchRecord } from "../../electron/launch.ts";
import { buildAgentBrowserNextActions } from "../../results/action-recommendations.ts";
import { appendUniqueAgentBrowserNextActions } from "../../results/next-actions.ts";

type ElectronNextActions = NonNullable<ReturnType<typeof buildAgentBrowserNextActions>>;

export function buildCompletedElectronLaunchNextActions(
  record: ElectronLaunchRecord,
): ElectronNextActions {
  return (
    buildAgentBrowserNextActions({
      electron: {
        launchId: record.launchId,
        sessionName: record.sessionName,
        status: record.cleanupState,
      },
      resultCategory: "success",
      successCategory: "completed",
    }) ?? []
  );
}

export function mergeElectronNextActions(
  launchNextActions: ElectronNextActions,
  mismatchNextActions: ElectronNextActions,
  hasMismatch: boolean,
): ElectronNextActions {
  return hasMismatch
    ? appendUniqueAgentBrowserNextActions([...mismatchNextActions], launchNextActions)
    : appendUniqueAgentBrowserNextActions([...launchNextActions], mismatchNextActions);
}

export function nonEmptyOrUndefined<Item>(items: Item[] | undefined): Item[] | undefined {
  return items && items.length > 0 ? items : undefined;
}

export function onlyItemOrUndefined<Item>(items: Item[] | undefined): Item | undefined {
  return items?.length === 1 ? items[0] : undefined;
}

export function severalItemsOrUndefined<Item>(items: Item[] | undefined): Item[] | undefined {
  return items && items.length > 1 ? items : undefined;
}
