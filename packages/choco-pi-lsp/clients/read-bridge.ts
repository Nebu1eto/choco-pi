import {
  isFiniteNumber,
  isObjectRecord,
  isString,
  type LspBoundaryValue,
} from "./runtime-guards.ts";

import { captureReadContentBindingAsync, type ReadRecord } from "./read-guard.ts";

export const READ_BRIDGE_KEY: unique symbol = Symbol.for("choco-pi-lsp:read-bridge");

export interface ReadBridgeEntry {
  filePath: string;
  requestedOffset: number;
  requestedLimit: number | undefined;
  consumer?: string;
}

export interface ReadBridge {
  readonly version: 1;
  recordRead(entry: ReadBridgeEntry): void;
}

interface BridgeReadGuard {
  recordReadAsync(record: ReadRecord): Promise<void>;
  trackPendingRead(filePath: string, recording: Promise<void>): void;
}

interface BridgeDeps {
  getReadGuard(): BridgeReadGuard;
  getTurnIndex(): number;
  peekWriteIndex(): number;
  isRecordable(filePath: string): boolean;
}

function isValidEntry(entry: LspBoundaryValue): entry is ReadBridgeEntry {
  if (!isObjectRecord(entry) || entry === null) return false;

  const e = entry;

  if (!isString(e.filePath) || e.filePath === "") return false;

  const offset = e.requestedOffset;
  if (
    !isFiniteNumber(offset) ||
    !Number.isFinite(offset) ||
    offset < 1 ||
    !Number.isInteger(offset)
  )
    return false;

  const limit = e.requestedLimit;
  if (limit !== undefined) {
    if (!isFiniteNumber(limit) || !Number.isFinite(limit) || limit < 1 || !Number.isInteger(limit))
      return false;
  }

  return true;
}

async function recordBridgeRead(readGuard: BridgeReadGuard, record: ReadRecord): Promise<void> {
  const contentBinding = await captureReadContentBindingAsync(
    record.filePath,
    record.effectiveOffset,
    record.effectiveLimit,
  );
  await readGuard.recordReadAsync(
    contentBinding === undefined ? record : { ...record, contentBinding },
  );
}

export function registerReadBridge(deps: BridgeDeps): ReadBridge | undefined {
  if (READ_BRIDGE_KEY in globalThis) return undefined;

  const bridge: ReadBridge = Object.freeze({
    version: 1 as const,
    recordRead(entry: ReadBridgeEntry): void {
      if (!isValidEntry(entry)) return;

      if (!deps.isRecordable(entry.filePath)) return;

      const offset = entry.requestedOffset;
      const limit = entry.requestedLimit ?? Number.MAX_SAFE_INTEGER;
      const readGuard = deps.getReadGuard();
      const record: ReadRecord = {
        filePath: entry.filePath,
        requestedOffset: offset,
        requestedLimit: limit,
        effectiveOffset: offset,
        effectiveLimit: limit,
        expandedByLsp: false,
        turnIndex: deps.getTurnIndex(),
        writeIndex: deps.peekWriteIndex(),
        timestamp: Date.now(),
        source: `bridge:${entry.consumer ?? "unknown"}`,
      };
      readGuard.trackPendingRead(entry.filePath, recordBridgeRead(readGuard, record));
    },
  });

  Object.defineProperty(globalThis, READ_BRIDGE_KEY, {
    value: bridge,
    writable: false,
    configurable: false,
    enumerable: false,
  });
  return bridge;
}
