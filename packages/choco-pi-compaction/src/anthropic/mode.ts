import {
  readTopLevelAgentSetting,
  writeTopLevelAgentSetting,
} from "@choco-pi/shared/agent-settings";
import { compile, oneOf } from "@earendil-works/pi-schema";
import type { Static } from "@earendil-works/pi-schema";

import type { JsonValue } from "../background/contract.ts";

export const ANTHROPIC_COMPACTION_MODE_KEY = "compactionAnthropic";

const AnthropicCompactionModeSchema = oneOf(["server-side", "choco-pi"]);
export type AnthropicCompactionMode = Static<typeof AnthropicCompactionModeSchema>;
const isAnthropicCompactionMode = compile(AnthropicCompactionModeSchema).check;
export const DEFAULT_ANTHROPIC_COMPACTION_MODE: AnthropicCompactionMode = "server-side";

export const OPAQUE_HISTORY_KEY = "compactionOpaqueHistory";

const OpaqueHistoryModeSchema = oneOf(["preserve", "allow-loss"]);
export type OpaqueHistoryMode = Static<typeof OpaqueHistoryModeSchema>;
const isOpaqueHistoryMode = compile(OpaqueHistoryModeSchema).check;
export const DEFAULT_OPAQUE_HISTORY_MODE: OpaqueHistoryMode = "preserve";

export function parseAnthropicCompactionMode(
  value: JsonValue | undefined,
): AnthropicCompactionMode {
  return isAnthropicCompactionMode(value) ? value : DEFAULT_ANTHROPIC_COMPACTION_MODE;
}

export async function readTopLevelSetting(
  agentDir: string,
  key: string,
): Promise<JsonValue | undefined> {
  return readTopLevelAgentSetting(agentDir, key);
}

export async function readAnthropicCompactionMode(
  agentDir: string,
): Promise<AnthropicCompactionMode> {
  return parseAnthropicCompactionMode(
    await readTopLevelSetting(agentDir, ANTHROPIC_COMPACTION_MODE_KEY),
  );
}

export function parseOpaqueHistoryMode(value: JsonValue | undefined): OpaqueHistoryMode {
  return isOpaqueHistoryMode(value) ? value : DEFAULT_OPAQUE_HISTORY_MODE;
}

export async function readOpaqueHistoryMode(agentDir: string): Promise<OpaqueHistoryMode> {
  return parseOpaqueHistoryMode(await readTopLevelSetting(agentDir, OPAQUE_HISTORY_KEY));
}

export async function writeOpaqueHistoryMode(
  agentDir: string,
  mode: OpaqueHistoryMode,
): Promise<void> {
  if (!isOpaqueHistoryMode(mode)) {
    throw new Error(`invalid ${OPAQUE_HISTORY_KEY} value`);
  }
  await writeTopLevelSetting(agentDir, OPAQUE_HISTORY_KEY, mode);
}

export async function writeAnthropicCompactionMode(
  agentDir: string,
  mode: AnthropicCompactionMode,
): Promise<void> {
  if (!isAnthropicCompactionMode(mode)) {
    throw new Error(`invalid ${ANTHROPIC_COMPACTION_MODE_KEY} value`);
  }
  await writeTopLevelSetting(agentDir, ANTHROPIC_COMPACTION_MODE_KEY, mode);
}

export async function writeTopLevelSetting(
  agentDir: string,
  key: string,
  value: JsonValue,
): Promise<void> {
  await writeTopLevelAgentSetting(agentDir, key, value);
}

export class AnthropicServerSideSession {
  private readonly sessions = new Map<
    string,
    { disabledReason: string | undefined; fallbackNotified: boolean }
  >();

  bind(sessionId: string): void {
    if (this.sessions.has(sessionId)) return;
    this.sessions.set(sessionId, { disabledReason: undefined, fallbackNotified: false });
  }

  release(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  isBound(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  isDisabled(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.disabledReason !== undefined;
  }

  disable(sessionId: string, reason: string): boolean {
    const entry = this.sessions.get(sessionId);
    if (entry === undefined || entry.disabledReason !== undefined) return false;
    entry.disabledReason = reason;
    return true;
  }

  claimFallbackNotice(sessionId: string): boolean {
    const entry = this.sessions.get(sessionId);
    if (entry === undefined || entry.fallbackNotified) return false;
    entry.fallbackNotified = true;
    return true;
  }
}
