import { mkdir, open, readdir, rename, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  BRIDGE_VERSION,
  readJson,
  writeJsonAtomic,
} from "../../../../packages/choco-pi-editor-context/src/live-session-client.ts";
import { isRuntimeRecord, type RuntimeValue } from "../runtime-values.ts";
import {
  releaseMailboxSubmission,
  reserveMailboxSubmission,
  type SubmittedMailboxClaim,
} from "../session-mailbox-delivery.ts";
import { formatHeldMessageNotice, readStopState } from "../stop-control.ts";
import {
  contentText,
  delay,
  deliveryErrorDetails,
  errorMessage,
  formatIncomingMessage,
  MAILBOX_ACCEPT_TIMEOUT_MS,
  MAILBOX_FALLBACK_INTERVAL_MS,
  MAILBOX_LOCK_STALE_MS,
  mailboxPath,
  messageMarker,
  parseMailboxMessage,
  startupAdmission,
  type DeliveryStage,
  type Lifecycle,
  type LiveSessionBridgeDependencies,
  type MailboxMessage,
} from "./types.ts";

async function releaseMailboxSequenceLock(lockPath: string): Promise<void> {
  try {
    await unlink(lockPath);
  } catch (error) {
    if (!isRuntimeRecord(error) || error.code !== "ENOENT") throw error;
  }
}

async function tryCreateSequenceLock(lockPath: string): Promise<boolean> {
  try {
    const handle = await open(lockPath, "wx", 0o600);
    await handle.close();
    return true;
  } catch (error) {
    if (!isRuntimeRecord(error) || error.code !== "EEXIST") throw error;
    return false;
  }
}

async function clearStaleSequenceLock(lockPath: string): Promise<void> {
  try {
    const lockStat = await stat(lockPath);
    if (Date.now() - lockStat.mtimeMs > MAILBOX_LOCK_STALE_MS) await unlink(lockPath);
  } catch (lockError) {
    if (!isRuntimeRecord(lockError) || lockError.code !== "ENOENT") throw lockError;
  }
}

async function acquireSequenceLock(lockPath: string): Promise<void> {
  while (!(await tryCreateSequenceLock(lockPath))) {
    await clearStaleSequenceLock(lockPath);
    await delay(25);
  }
}

async function advanceSequence(statePath: string): Promise<number> {
  const state = await readJson(statePath);
  const previous =
    isRuntimeRecord(state) && Number.isSafeInteger(state.sequence) && Number(state.sequence) >= 0
      ? Number(state.sequence)
      : 0;
  const sequence = previous + 1;
  if (!Number.isSafeInteger(sequence)) throw new Error("Mailbox sequence is exhausted.");
  await writeJsonAtomic(statePath, { version: BRIDGE_VERSION, sequence });
  return sequence;
}

async function withNextMailboxSequence(
  directory: string,
  writeMessage: (sequence: number) => Promise<void>,
): Promise<void> {
  const lockPath = join(directory, ".sequence.lock");
  await acquireSequenceLock(lockPath);
  try {
    await writeMessage(await advanceSequence(join(directory, ".sequence.json")));
  } catch (error) {
    await releaseMailboxSequenceLock(lockPath).catch(() => undefined);
    throw error;
  }
  await releaseMailboxSequenceLock(lockPath);
}

export async function queueMailboxMessage(message: MailboxMessage): Promise<void> {
  const directory = mailboxPath(message.targetSessionId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await withNextMailboxSequence(directory, async (sequence) => {
    await writeJsonAtomic(
      join(directory, `${sequence.toString().padStart(20, "0")}-${message.id}.json`),
      message,
    );
  });
}

export type MailboxController = {
  reportDeliveryError(lifecycle: Lifecycle, stage: DeliveryStage, error: RuntimeValue): void;
  reconcileSubmitted(lifecycle: Lifecycle): Promise<void>;
  releaseHeldMessages(lifecycle: Lifecycle): Promise<void>;
  drainMailbox(lifecycle: Lifecycle): Promise<void>;
  watchMailbox(lifecycle: Lifecycle, directory: string): Promise<void>;
};

type MailboxCore = {
  pi: ExtensionAPI;
  ownerId: string;
  dependencies: LiveSessionBridgeDependencies;
  isCurrent: (lifecycle: Lifecycle) => boolean;
};

type ClaimedFile = { claimedPath: string; sourcePath: string };

type FileStep = "next" | "stop";

type ClaimRead =
  | { read: true; message: MailboxMessage | undefined }
  | { read: false; step: FileStep };

const CLAIMED_SUFFIX = ".claimed";

function isMissingFile(error: RuntimeValue): boolean {
  return isRuntimeRecord(error) && error.code === "ENOENT";
}

function transcriptHasMessage(core: MailboxCore, lifecycle: Lifecycle, messageId: string): boolean {
  if (!core.isCurrent(lifecycle)) return false;
  const marker = messageMarker(messageId);
  return lifecycle.ctx.sessionManager
    .getBranch()
    .some(
      (entry) =>
        entry.type === "message" &&
        isRuntimeRecord(entry.message) &&
        contentText(entry.message.content, true).includes(marker),
    );
}

async function restoreClaim(
  core: MailboxCore,
  lifecycle: Lifecycle,
  claim: ClaimedFile,
): Promise<void> {
  if (!core.isCurrent(lifecycle)) return;
  try {
    await rename(claim.claimedPath, claim.sourcePath);
  } catch (error) {
    if (!isMissingFile(error)) throw error;
  }
}

function reportDeliveryError(
  core: MailboxCore,
  lifecycle: Lifecycle,
  stage: DeliveryStage,
  error: RuntimeValue,
): void {
  if (!core.isCurrent(lifecycle)) return;
  core.pi.sendMessage(
    {
      customType: "choco-pi:session-bridge-error",
      content: `Session bridge delivery error: ${errorMessage(error)}`,
      display: true,
      details: deliveryErrorDetails(stage, error),
    },
    { triggerTurn: false },
  );
}

async function restoreClaimOrReport(
  core: MailboxCore,
  lifecycle: Lifecycle,
  claim: ClaimedFile,
): Promise<void> {
  try {
    await restoreClaim(core, lifecycle, claim);
  } catch (restoreError) {
    reportDeliveryError(core, lifecycle, "claim-restore", restoreError);
  }
}

async function removeAcceptedClaim(
  core: MailboxCore,
  lifecycle: Lifecycle,
  messageId: string,
  claim: SubmittedMailboxClaim,
): Promise<void> {
  try {
    await unlink(claim.claimedPath);
  } catch (error) {
    if (!isMissingFile(error)) {
      reportDeliveryError(core, lifecycle, "claim-unlink", error);
      return;
    }
  }
  if (core.isCurrent(lifecycle)) releaseMailboxSubmission(lifecycle.submitted, messageId);
}

async function restoreExpiredClaim(
  core: MailboxCore,
  lifecycle: Lifecycle,
  messageId: string,
  claim: SubmittedMailboxClaim,
): Promise<void> {
  try {
    await restoreClaim(core, lifecycle, claim);
    if (core.isCurrent(lifecycle)) releaseMailboxSubmission(lifecycle.submitted, messageId);
  } catch (error) {
    reportDeliveryError(core, lifecycle, "claim-restore", error);
  }
}

async function reconcileClaim(
  core: MailboxCore,
  lifecycle: Lifecycle,
  messageId: string,
  claim: SubmittedMailboxClaim,
): Promise<void> {
  if (transcriptHasMessage(core, lifecycle, messageId)) {
    await removeAcceptedClaim(core, lifecycle, messageId, claim);
    return;
  }
  if (lifecycle.ctx.isIdle() && Date.now() - claim.submittedAt >= MAILBOX_ACCEPT_TIMEOUT_MS) {
    await restoreExpiredClaim(core, lifecycle, messageId, claim);
  }
}

async function reconcileSubmitted(core: MailboxCore, lifecycle: Lifecycle): Promise<void> {
  if (!core.isCurrent(lifecycle)) return;
  for (const [messageId, claim] of lifecycle.submitted) {
    if (!core.isCurrent(lifecycle)) return;
    await reconcileClaim(core, lifecycle, messageId, claim);
  }
}

function holdMessage(lifecycle: Lifecycle, message: MailboxMessage, claim: ClaimedFile): void {
  if (lifecycle.held.has(message.id)) return;
  lifecycle.held.set(message.id, {
    message,
    claimedPath: claim.claimedPath,
    sourcePath: claim.sourcePath,
  });
  lifecycle.ctx.ui.notify(formatHeldMessageNotice(message.fromSessionId), "info");
}

async function admitAndSend(
  core: MailboxCore,
  lifecycle: Lifecycle,
  message: MailboxMessage,
  claim: ClaimedFile,
): Promise<void> {
  while (lifecycle.admission) {
    await lifecycle.admission.started;
    if (!core.isCurrent(lifecycle)) return;
  }
  if (readStopState(lifecycle.sessionId).closed) {
    releaseMailboxSubmission(lifecycle.submitted, message.id);
    holdMessage(lifecycle, message, claim);
    return;
  }
  const admission = lifecycle.ctx.isIdle() ? startupAdmission() : undefined;
  lifecycle.admission = admission;
  core.pi.sendUserMessage(
    formatIncomingMessage(message.fromSessionId, message.message, message.id),
    {
      deliverAs: "steer",
    },
  );
  if (admission) await admission.started;
}

async function abandonDispatch(
  core: MailboxCore,
  lifecycle: Lifecycle,
  message: MailboxMessage,
  claim: ClaimedFile,
): Promise<void> {
  const admission = lifecycle.admission;
  lifecycle.admission = undefined;
  admission?.release();
  releaseMailboxSubmission(lifecycle.submitted, message.id);
  lifecycle.mailboxRetryAt = Date.now() + MAILBOX_FALLBACK_INTERVAL_MS;
  await restoreClaimOrReport(core, lifecycle, claim);
}

async function dispatchClaimedMessage(
  core: MailboxCore,
  lifecycle: Lifecycle,
  message: MailboxMessage,
  claim: ClaimedFile,
): Promise<void> {
  if (!core.isCurrent(lifecycle)) return;
  if (transcriptHasMessage(core, lifecycle, message.id)) {
    await unlink(claim.claimedPath);
    return;
  }
  if (readStopState(lifecycle.sessionId).closed) {
    holdMessage(lifecycle, message, claim);
    return;
  }
  const reservation: SubmittedMailboxClaim = {
    claimedPath: claim.claimedPath,
    sourcePath: claim.sourcePath,
    submittedAt: Date.now(),
  };
  if (!reserveMailboxSubmission(lifecycle.submitted, message.id, reservation)) return;
  try {
    await admitAndSend(core, lifecycle, message, claim);
  } catch (error) {
    await abandonDispatch(core, lifecycle, message, claim);
    throw error;
  }
}

function isDrainableFile(file: string, recoverClaimed: boolean): boolean {
  if (file.startsWith(".")) return false;
  return file.endsWith(".json") || (recoverClaimed && file.endsWith(CLAIMED_SUFFIX));
}

async function listMailboxFiles(
  directory: string,
  recoverClaimed: boolean,
): Promise<string[] | undefined> {
  try {
    const directoryEntries = await readdir(directory);
    return directoryEntries
      .filter((file) => isDrainableFile(file, recoverClaimed))
      .sort((left, right) => left.localeCompare(right));
  } catch (error) {
    if (isMissingFile(error)) return undefined;
    throw error;
  }
}

function claimFor(ownerId: string, directory: string, file: string): ClaimedFile {
  const listedPath = join(directory, file);
  const originalName = file.replace(/\.json(?:\.\d+\.[A-Za-z0-9-]+\.claimed)?$/, ".json");
  const claimedPath = file.endsWith(CLAIMED_SUFFIX)
    ? listedPath
    : `${listedPath}.${process.pid}.${ownerId}.claimed`;
  return { claimedPath, sourcePath: join(directory, originalName) };
}

async function claimListedFile(listedPath: string, claimedPath: string): Promise<boolean> {
  try {
    await rename(listedPath, claimedPath);
    return true;
  } catch (error) {
    if (isMissingFile(error)) return false;
    throw error;
  }
}

async function handleUnreadableClaim(
  core: MailboxCore,
  lifecycle: Lifecycle,
  claim: ClaimedFile,
  error: RuntimeValue,
): Promise<void> {
  if (error instanceof SyntaxError) {
    reportDeliveryError(core, lifecycle, "claim-parse", error);
    await unlink(claim.claimedPath);
    return;
  }
  lifecycle.mailboxRetryAt = Date.now() + MAILBOX_FALLBACK_INTERVAL_MS;
  await restoreClaimOrReport(core, lifecycle, claim);
  reportDeliveryError(core, lifecycle, "claim-read", error);
}

async function readClaim(
  core: MailboxCore,
  lifecycle: Lifecycle,
  claim: ClaimedFile,
): Promise<ClaimRead> {
  try {
    return { read: true, message: parseMailboxMessage(await readJson(claim.claimedPath)) };
  } catch (error) {
    if (!core.isCurrent(lifecycle)) return { read: false, step: "stop" };
    await handleUnreadableClaim(core, lifecycle, claim, error);
    return { read: false, step: "next" };
  }
}

function isAddressedHere(message: MailboxMessage, lifecycle: Lifecycle): boolean {
  return (
    message.targetSessionId === lifecycle.sessionId && message.fromSessionId !== lifecycle.sessionId
  );
}

async function deliverMailboxFile(
  core: MailboxCore,
  lifecycle: Lifecycle,
  directory: string,
  file: string,
): Promise<FileStep> {
  const claim = claimFor(core.ownerId, directory, file);
  if (!file.endsWith(CLAIMED_SUFFIX)) {
    if (!(await claimListedFile(join(directory, file), claim.claimedPath))) return "next";
    if (!core.isCurrent(lifecycle)) return "stop";
  }
  const claimRead = await readClaim(core, lifecycle, claim);
  if (!claimRead.read) return claimRead.step;
  if (!core.isCurrent(lifecycle)) return "stop";
  const { message } = claimRead;
  if (message === undefined || !isAddressedHere(message, lifecycle)) {
    await unlink(claim.claimedPath);
    return "next";
  }
  try {
    await dispatchClaimedMessage(core, lifecycle, message, claim);
  } catch (error) {
    reportDeliveryError(core, lifecycle, "dispatch", error);
  }
  return "next";
}

async function deliverMailboxFiles(
  core: MailboxCore,
  lifecycle: Lifecycle,
  directory: string,
  files: readonly string[],
): Promise<boolean> {
  for (const file of files) {
    if (!core.isCurrent(lifecycle)) return false;
    if ((await deliverMailboxFile(core, lifecycle, directory, file)) === "stop") return false;
  }
  return true;
}

async function drainMailboxOnce(core: MailboxCore, lifecycle: Lifecycle): Promise<void> {
  const directory = core.dependencies.mailboxPath(lifecycle.sessionId);
  const files = await listMailboxFiles(directory, lifecycle.recoverClaimedMessages);
  if (files === undefined || !core.isCurrent(lifecycle)) return;
  if (!(await deliverMailboxFiles(core, lifecycle, directory, files))) return;
  lifecycle.recoverClaimedMessages = false;
  await reconcileSubmitted(core, lifecycle);
}

function drainInBackground(core: MailboxCore, lifecycle: Lifecycle): void {
  void drainMailbox(core, lifecycle).catch((cause: unknown) => {
    reportDeliveryError(core, lifecycle, "drain", cause);
  });
}

async function drainMailbox(core: MailboxCore, lifecycle: Lifecycle): Promise<void> {
  if (!core.isCurrent(lifecycle)) return;
  if (Date.now() < lifecycle.mailboxRetryAt) return;
  if (lifecycle.mailboxRunning) {
    lifecycle.mailboxPending = true;
    return;
  }
  lifecycle.mailboxRunning = true;
  lifecycle.mailboxPending = false;
  try {
    await drainMailboxOnce(core, lifecycle);
  } finally {
    lifecycle.mailboxRunning = false;
    if (core.isCurrent(lifecycle) && lifecycle.mailboxPending) drainInBackground(core, lifecycle);
  }
}

async function releaseHeldMessages(core: MailboxCore, lifecycle: Lifecycle): Promise<void> {
  for (const [messageId, held] of Array.from(lifecycle.held)) {
    if (!core.isCurrent(lifecycle) || readStopState(lifecycle.sessionId).closed) return;
    lifecycle.held.delete(messageId);
    try {
      await dispatchClaimedMessage(core, lifecycle, held.message, held);
    } catch (error) {
      reportDeliveryError(core, lifecycle, "dispatch", error);
    }
  }
  await drainMailbox(core, lifecycle);
}

async function watchMailbox(
  core: MailboxCore,
  lifecycle: Lifecycle,
  directory: string,
): Promise<void> {
  try {
    await core.dependencies.watchMailbox(directory, lifecycle.abortController.signal, () => {
      if (core.isCurrent(lifecycle)) drainInBackground(core, lifecycle);
    });
  } catch (error) {
    if (!isRuntimeRecord(error) || error.name !== "AbortError") throw error;
  }
}

export function createMailboxController(
  pi: ExtensionAPI,
  ownerId: string,
  dependencies: LiveSessionBridgeDependencies,
  isCurrent: (lifecycle: Lifecycle) => boolean,
): MailboxController {
  const core: MailboxCore = { pi, ownerId, dependencies, isCurrent };
  return {
    reportDeliveryError: (lifecycle, stage, error) => {
      reportDeliveryError(core, lifecycle, stage, error);
    },
    reconcileSubmitted: (lifecycle) => reconcileSubmitted(core, lifecycle),
    releaseHeldMessages: (lifecycle) => releaseHeldMessages(core, lifecycle),
    drainMailbox: (lifecycle) => drainMailbox(core, lifecycle),
    watchMailbox: (lifecycle, directory) => watchMailbox(core, lifecycle, directory),
  };
}
