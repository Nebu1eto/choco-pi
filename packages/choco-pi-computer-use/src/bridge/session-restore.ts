import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { AGENT_TOOL_NAMES } from "../contract.ts";
import { retryFailedHostLookup } from "../app-policy.ts";
import { isJsonObject, isString, type JsonObject } from "../json.ts";
import { clearStoredOutputs } from "../output.ts";
import { resetSessionScope, runInSessionScope, type SessionScope } from "../runtime.ts";
import {
  decodePersistedToolDetails,
  type PersistedDesktopObservation,
} from "./persisted-details.ts";
import {
  clearSessionRootRefs,
  desktopResourceKey,
  registerComputerUseSession,
  resourceScheduler,
  runtimeState,
  savedStates,
  sessionKeyOf,
} from "./state-store.ts";
import { windowRecordIdentity } from "./targets.ts";
import type { WindowRefRecord } from "./types.ts";

export function beginComputerUseSession(ctx: ExtensionContext): SessionScope {
  const sessionKey = sessionKeyOf(ctx);
  clearStoredOutputs(sessionKey);
  registerComputerUseSession(sessionKey);
  retryFailedHostLookup();
  const scope = resetSessionScope(sessionKey);
  runInSessionScope(scope, () => {
    reconstructStateFromBranch(ctx);
  });
  return scope;
}

function persistedToolDetails(entry: SessionEntry): JsonObject | undefined {
  if (entry.type !== "message") return undefined;
  const message = entry.message;
  if (message.role !== "toolResult" || !isString(message.toolName)) return undefined;
  if (!AGENT_TOOL_NAMES.has(message.toolName)) return undefined;
  const details: unknown = message.details;
  return isJsonObject(details) ? details : undefined;
}

function restoreWindowRefs(windows: WindowRefRecord[]): void {
  for (const record of windows) {
    runtimeState.windowRefs.set(record.ref, record);
    runtimeState.windowRefByIdentity.set(windowRecordIdentity(record), record.ref);
    const match = /^@r(\d+)$/.exec(record.ref);
    if (match)
      runtimeState.nextRootRefIndex = Math.max(runtimeState.nextRootRefIndex, Number(match[1]) + 1);
  }
}

function restoreDesktopState(
  observation: PersistedDesktopObservation,
  restoredResources: Set<string>,
): void {
  const { target, capture, outline, note } = observation;
  const resourceKey = desktopResourceKey(target);
  if (restoredResources.has(resourceKey)) return;
  const epoch = 0;
  resourceScheduler.restoreEpoch(resourceKey, epoch);
  savedStates.set({
    stateId: capture.stateId,
    resourceKey,
    epoch,
    value: {
      kind: "desktop",
      target,
      capture,
      outline,
      look: {
        lookId: outline.lookId,
        capturedAt: capture.timestamp / 1000,
        window: {
          windowId: target.windowId,
          framePoints: { x: 0, y: 0, w: capture.width, h: capture.height },
          scaleFactor: capture.scaleFactor,
          isModal: false,
          role: "",
          subrole: "",
        },
        image: { jpegBase64: "", width: capture.width, height: capture.height },
        timings: {},
      },
      note,
    },
  });
  restoredResources.add(resourceKey);
}

export function reconstructStateFromBranch(ctx: ExtensionContext): void {
  savedStates.clear();
  clearSessionRootRefs();
  const restoredResources = new Set<string>();
  for (const entry of [...ctx.sessionManager.getBranch()].reverse()) {
    const details = persistedToolDetails(entry);
    const decoded = details ? decodePersistedToolDetails(details) : undefined;
    if (decoded?.kind === "roots") restoreWindowRefs(decoded.windows);
    else if (decoded?.kind === "desktop")
      restoreDesktopState(decoded.observation, restoredResources);
  }
}
