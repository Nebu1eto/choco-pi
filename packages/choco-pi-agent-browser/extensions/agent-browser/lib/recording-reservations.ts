import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { extractUpstreamCommandTokens } from "./argv-descriptor.ts";
import {
  getAgentBrowserSessionIdentityKey,
  isAgentBrowserSessionIdentityKeyInNamespace,
} from "./argv-grammar.ts";
import { batchHasSuccessfulCloseAll, getSuccessfulBatchCloseLifecycle } from "./batch-lifecycle.ts";
import { isCloseAllCommand, isCloseCommand } from "./command-taxonomy.ts";
import {
  hasRuntimeType,
  isRecord,
  isRuntimeArray,
  isString,
  type RuntimeRecord,
  type RuntimeValue,
} from "./parsing.ts";
import type { RuntimeValue as HostValue } from "@choco-pi/shared/runtime-values";
import {
  isPendingRecordingArtifact,
  isPendingRecordingCommand,
  isSessionArtifactManifest,
} from "./results/artifact-manifest.ts";
import type {
  FileArtifactMetadata,
  SessionArtifactManifest,
  SessionArtifactManifestEntry,
} from "./results/contracts.ts";

export const RECORDING_RESERVATION_ENTRY_TYPE = "agent-browser-recording-reservation";

export interface ActiveRecordingReservation {
  additionalDestinations?: RecordingReservedDestination[];
  absolutePath: string;
  cwd: string;
  namespace?: string;
  path: string;
  sessionName: string;
}

export interface RecordingReservedDestination {
  absolutePath: string;
  kind: "image";
  path: string;
  role: "contact-sheet";
}

export function enumerateRecordingReservationDestinations(
  reservation: ActiveRecordingReservation,
): Array<{ absolutePath: string; path: string }> {
  return [
    { absolutePath: reservation.absolutePath, path: reservation.path },
    ...(reservation.additionalDestinations ?? []).map(({ absolutePath, path }) => ({
      absolutePath,
      path,
    })),
  ];
}

export interface RecordingReservationTransition {
  reservation: ActiveRecordingReservation;
  state: "active" | "closed";
}

function getReservationKey(
  reservation: Pick<ActiveRecordingReservation, "namespace" | "sessionName">,
): string {
  return getAgentBrowserSessionIdentityKey(reservation.sessionName, reservation.namespace);
}

function getArtifactReservation(
  artifact: FileArtifactMetadata,
): ActiveRecordingReservation | undefined {
  if (!artifact.session || artifact.command !== "record" || artifact.kind !== "video")
    return undefined;
  return {
    absolutePath: artifact.absolutePath,
    cwd: artifact.cwd ?? process.cwd(),
    namespace: artifact.namespace,
    path: artifact.path,
    sessionName: artifact.session,
  };
}

function getContactSheetDestination(
  artifact: FileArtifactMetadata,
): RecordingReservedDestination | undefined {
  if (!artifact.session || artifact.command !== "record" || artifact.kind !== "image")
    return undefined;
  return {
    absolutePath: artifact.absolutePath,
    kind: "image",
    path: artifact.path,
    role: "contact-sheet",
  };
}

interface RecordingArtifactUpdates {
  pendingBySession: Map<string, ActiveRecordingReservation>;
  terminalBySession: Map<string, ActiveRecordingReservation>;
}

function collectContactSheetUpdate(
  updates: RecordingArtifactUpdates,
  reservations: Map<string, ActiveRecordingReservation>,
  artifact: FileArtifactMetadata,
  contactSheet: RecordingReservedDestination,
): void {
  const key = getAgentBrowserSessionIdentityKey(artifact.session ?? "", artifact.namespace);
  const pending = updates.pendingBySession.get(key) ?? reservations.get(key);
  if (!pending || !isPendingRecordingArtifact(artifact)) return;
  updates.pendingBySession.set(key, { ...pending, additionalDestinations: [contactSheet] });
}

function collectRecordingArtifactUpdates(
  reservations: Map<string, ActiveRecordingReservation>,
  artifacts: readonly FileArtifactMetadata[],
): RecordingArtifactUpdates {
  const updates: RecordingArtifactUpdates = {
    pendingBySession: new Map(),
    terminalBySession: new Map(),
  };
  for (const artifact of artifacts) {
    const contactSheet = getContactSheetDestination(artifact);
    if (contactSheet) {
      collectContactSheetUpdate(updates, reservations, artifact, contactSheet);
      continue;
    }
    const reservation = getArtifactReservation(artifact);
    if (!reservation) continue;
    const key = getReservationKey(reservation);
    if (isPendingRecordingArtifact(artifact)) updates.pendingBySession.set(key, reservation);
    else updates.terminalBySession.set(key, reservation);
  }
  return updates;
}

function reservationDestinationChanged(
  existing: ActiveRecordingReservation | undefined,
  pending: ActiveRecordingReservation,
): boolean {
  return (
    !existing || existing.absolutePath !== pending.absolutePath || existing.cwd !== pending.cwd
  );
}

export function applyRecordingArtifactsToReservations(
  reservations: Map<string, ActiveRecordingReservation>,
  artifacts: readonly FileArtifactMetadata[],
): RecordingReservationTransition[] {
  const { pendingBySession, terminalBySession } = collectRecordingArtifactUpdates(
    reservations,
    artifacts,
  );
  const transitions: RecordingReservationTransition[] = [];
  for (const key of terminalBySession.keys()) {
    if (pendingBySession.has(key)) continue;
    const existing = reservations.get(key);
    if (!existing) continue;
    reservations.delete(key);
    transitions.push({ reservation: existing, state: "closed" });
  }
  for (const [key, pending] of pendingBySession) {
    const existing = reservations.get(key);
    reservations.set(key, pending);
    if (reservationDestinationChanged(existing, pending)) {
      transitions.push({ reservation: pending, state: "active" });
    }
  }
  return transitions;
}

export function retireRecordingReservation(
  reservations: Map<string, ActiveRecordingReservation>,
  sessionName: string,
  namespace?: string,
): ActiveRecordingReservation | undefined {
  const key = getAgentBrowserSessionIdentityKey(sessionName, namespace);
  const reservation = reservations.get(key);
  if (reservation) reservations.delete(key);
  return reservation;
}

export function appendRecordingReservationTransition(
  pi: ExtensionAPI,
  transition: RecordingReservationTransition,
): void {
  const { reservation, state } = transition;
  pi.appendEntry(RECORDING_RESERVATION_ENTRY_TYPE, {
    additionalDestinations: state === "active" ? reservation.additionalDestinations : undefined,
    absolutePath: state === "active" ? reservation.absolutePath : undefined,
    cwd: state === "active" ? reservation.cwd : undefined,
    namespace: reservation.namespace,
    path: state === "active" ? reservation.path : undefined,
    sessionName: reservation.sessionName,
    state,
    version: 2,
  });
}

function parseContactSheetDestination(
  destination: HostValue,
): RecordingReservedDestination | undefined {
  if (
    !isRecord(destination) ||
    !hasRuntimeType(destination.absolutePath, "string") ||
    !hasRuntimeType(destination.path, "string") ||
    destination.kind !== "image" ||
    destination.role !== "contact-sheet"
  )
    return undefined;
  return {
    absolutePath: destination.absolutePath,
    kind: "image",
    path: destination.path,
    role: "contact-sheet",
  };
}

function parseAdditionalDestinations(value: HostValue): RecordingReservedDestination[] | undefined {
  if (!isRuntimeArray(value)) return undefined;
  const destinations: RecordingReservedDestination[] = [];
  for (const entry of value) {
    const destination = parseContactSheetDestination(entry);
    if (!destination) return undefined;
    destinations.push(destination);
  }
  return destinations;
}

function hasReservationTransitionHeader(data: RuntimeRecord<RuntimeValue>): boolean {
  if (data.version !== 1 && data.version !== 2) return false;
  if (data.state !== "active" && data.state !== "closed") return false;
  if (!hasRuntimeType(data.sessionName, "string") || data.sessionName.length === 0) return false;
  return data.namespace === undefined || hasRuntimeType(data.namespace, "string");
}

function parseActiveReservation(
  data: RuntimeRecord<RuntimeValue>,
  sessionName: string,
  namespace: string | undefined,
): ActiveRecordingReservation | undefined {
  if (
    !hasRuntimeType(data.absolutePath, "string") ||
    !hasRuntimeType(data.cwd, "string") ||
    !hasRuntimeType(data.path, "string")
  )
    return undefined;
  const additionalDestinations =
    data.version === 2 && data.additionalDestinations !== undefined
      ? parseAdditionalDestinations(data.additionalDestinations)
      : [];
  if (!additionalDestinations) return undefined;
  return {
    additionalDestinations: additionalDestinations.length > 0 ? additionalDestinations : undefined,
    absolutePath: data.absolutePath,
    cwd: data.cwd,
    namespace,
    path: data.path,
    sessionName,
  };
}

function parseReservationTransition(data: HostValue): RecordingReservationTransition | undefined {
  if (!isRecord(data) || !hasReservationTransitionHeader(data)) return undefined;
  const sessionName = hasRuntimeType(data.sessionName, "string") ? data.sessionName : "";
  const namespace = hasRuntimeType(data.namespace, "string") ? data.namespace : undefined;
  if (data.state === "closed") {
    return {
      reservation: { absolutePath: "", cwd: "", namespace, path: "", sessionName },
      state: "closed",
    };
  }
  const reservation = parseActiveReservation(data, sessionName, namespace);
  return reservation ? { reservation, state: "active" } : undefined;
}

export interface RecordingReservationBranchState {
  active: Map<string, ActiveRecordingReservation>;
  terminal: Map<string, ActiveRecordingReservation>;
}

function applyReservationTransitionEntry(
  state: RecordingReservationBranchState,
  data: HostValue,
): void {
  const transition = parseReservationTransition(data);
  if (!transition) return;
  const key = getReservationKey(transition.reservation);
  if (transition.state === "active") {
    state.active.set(key, transition.reservation);
    state.terminal.delete(key);
    return;
  }
  state.active.delete(key);
  state.terminal.set(key, transition.reservation);
}

function compareManifestRecordingEntries(
  left: SessionArtifactManifestEntry,
  right: SessionArtifactManifestEntry,
): number {
  return (
    left.createdAtMs - right.createdAtMs ||
    Number(isPendingRecordingCommand(left.command, left.subcommand, left.kind)) -
      Number(isPendingRecordingCommand(right.command, right.subcommand, right.kind)) ||
    left.path.localeCompare(right.path)
  );
}

function toRecordingVideoArtifact(
  manifestEntry: SessionArtifactManifestEntry,
): FileArtifactMetadata {
  return {
    absolutePath: manifestEntry.absolutePath ?? manifestEntry.path,
    command: manifestEntry.command,
    cwd: manifestEntry.cwd,
    kind: "video",
    namespace: manifestEntry.namespace,
    path: manifestEntry.path,
    session: manifestEntry.session,
    status: isPendingRecordingCommand(manifestEntry.command, manifestEntry.subcommand, "video")
      ? "pending"
      : "saved",
    subcommand: manifestEntry.subcommand,
  };
}

function getManifestRecordingArtifacts(manifest: SessionArtifactManifest): FileArtifactMetadata[] {
  return [...manifest.entries]
    .sort(compareManifestRecordingEntries)
    .filter(
      (manifestEntry) =>
        manifestEntry.command === "record" &&
        manifestEntry.kind === "video" &&
        manifestEntry.session,
    )
    .map(toRecordingVideoArtifact);
}

function applyManifestRecordings(
  state: RecordingReservationBranchState,
  manifest: SessionArtifactManifest,
): void {
  for (const artifact of getManifestRecordingArtifacts(manifest)) {
    const reservation = getArtifactReservation(artifact);
    if (!reservation) continue;
    const key = getReservationKey(reservation);
    applyRecordingArtifactsToReservations(state.active, [artifact]);
    if (isPendingRecordingArtifact(artifact)) state.terminal.delete(key);
    else state.terminal.set(key, reservation);
  }
}

function toolMessageSucceeded(
  message: RuntimeRecord<RuntimeValue>,
  details: RuntimeRecord<RuntimeValue>,
): boolean {
  if (hasRuntimeType(message.isError, "boolean")) return !message.isError;
  return !hasRuntimeType(details.exitCode, "number") || details.exitCode === 0;
}

function closeNamespaceReservations(
  state: RecordingReservationBranchState,
  namespace: string | undefined,
): void {
  for (const [key, reservation] of state.active) {
    if (!isAgentBrowserSessionIdentityKeyInNamespace(key, namespace)) continue;
    state.terminal.set(key, reservation);
    state.active.delete(key);
  }
}

function closeSessionReservation(
  state: RecordingReservationBranchState,
  sessionName: string,
  namespace: string | undefined,
): void {
  const key = getAgentBrowserSessionIdentityKey(sessionName, namespace);
  const reservation = state.active.get(key);
  if (reservation) state.terminal.set(key, reservation);
  state.active.delete(key);
}

function applyToolMessageCloses(
  state: RecordingReservationBranchState,
  details: RuntimeRecord<RuntimeValue>,
  messageSucceeded: boolean,
): void {
  const args = isRuntimeArray(details.args) && details.args.every(isString) ? details.args : [];
  const namespace = hasRuntimeType(details.namespace, "string") ? details.namespace : undefined;
  const closeAllApplied =
    details.closeAllApplied === true ||
    (messageSucceeded && isCloseAllCommand(extractUpstreamCommandTokens(args))) ||
    batchHasSuccessfulCloseAll(details.batchSteps);
  if (closeAllApplied) {
    closeNamespaceReservations(state, namespace);
    return;
  }
  const directCloseSucceeded =
    messageSucceeded &&
    isCloseCommand(hasRuntimeType(details.command, "string") ? details.command : undefined);
  const batchRecordingClosed =
    getSuccessfulBatchCloseLifecycle(details.batchSteps)?.recordingClosedAfterBatch === true;
  if (
    (directCloseSucceeded || batchRecordingClosed) &&
    hasRuntimeType(details.sessionName, "string")
  )
    closeSessionReservation(state, details.sessionName, namespace);
}

function applyToolMessageEntry(
  state: RecordingReservationBranchState,
  entry: RuntimeRecord<RuntimeValue>,
): void {
  const message = isRecord(entry.message) ? entry.message : undefined;
  if (message?.toolName !== "agent_browser" || !isRecord(message.details)) return;
  const details = message.details;
  if (isSessionArtifactManifest(details.artifactManifest))
    applyManifestRecordings(state, details.artifactManifest);
  applyToolMessageCloses(state, details, toolMessageSucceeded(message, details));
}

export function restoreRecordingReservationStateFromBranch(
  branch: unknown[],
): RecordingReservationBranchState {
  const state: RecordingReservationBranchState = { active: new Map(), terminal: new Map() };
  for (const entry of branch) {
    if (!isRecord(entry)) continue;
    if (entry.type === "custom" && entry.customType === RECORDING_RESERVATION_ENTRY_TYPE) {
      applyReservationTransitionEntry(state, entry.data);
      continue;
    }
    if (entry.type === "message") applyToolMessageEntry(state, entry);
  }
  return state;
}
