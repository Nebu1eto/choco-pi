import { cleanupOpenAICodexTransportSession } from "../providers/openai-codex/transport-cleanup.ts";
import { writeGlobalSlot } from "@choco-pi/shared/symbols";

export const CODEX_TRANSPORT_CLEANUP_SYMBOL: unique symbol = Symbol.for(
  "choco-pi-codex:transport-cleanup",
);

export interface CodexTransportCleanupCandidate {
  cleanupOwner(ownerId: string): void;
}

const CODEX_TRANSPORT_CLEANUP_CANDIDATE: CodexTransportCleanupCandidate = Object.freeze({
  cleanupOwner: cleanupOpenAICodexTransportSession,
});

export function registerCodexTransportCleanup(): CodexTransportCleanupCandidate {
  writeGlobalSlot(CODEX_TRANSPORT_CLEANUP_SYMBOL, CODEX_TRANSPORT_CLEANUP_CANDIDATE);
  return CODEX_TRANSPORT_CLEANUP_CANDIDATE;
}
