import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { compile, lit, num, obj, str, union } from "@earendil-works/pi-schema";
import { isObject, isString, propertiesWhen, type RuntimeValue } from "../lib/runtime-values.ts";
import {
  summarizeChanges,
  type ChangeSummary,
  type CheckpointAnchors,
  type GitSnapshot,
} from "./git-snapshot.ts";

export const CHECKPOINT_ENTRY = "choco-pi:file-checkpoint";
export const RESTORE_ENTRY = "choco-pi:file-checkpoint-restored";

export type FileCheckpoint = GitSnapshot & {
  version: 1 | 2;
  timestamp: string;
  turnIndex: number;
  label: string;
};

export type SessionTurn = {
  entryId: string;
  index: number;
  label: string;
  timestamp: string;
  checkpoint?: FileCheckpoint;
  checkpointEntryId?: string;
};

export type TurnTimelineItem = {
  turn: SessionTurn;
  changes?: ChangeSummary;
};

function textParts(part: RuntimeValue): string[] {
  if (!isObject(part) || part === null) return [];
  if (!("type" in part) || part.type !== "text") return [];
  return "text" in part && isString(part.text) ? [part.text] : [];
}

function messageContentText(content: RuntimeValue): string {
  if (isString(content)) return content;
  if (Array.isArray(content)) return content.flatMap(textParts).join(" ");
  return "";
}

export function messageContentLabel(content: RuntimeValue): string {
  const text = messageContentText(content);
  return text.replaceAll(/\s+/g, " ").trim().slice(0, 240) || "User turn";
}

const checkpointFields = {
  worktreeTree: str(),
  timestamp: str(),
  turnIndex: num(),
  label: str(),
};

const isCheckpointRecord = compile(
  union([
    obj({ version: lit(1), indexTree: str(), ...checkpointFields }, { open: true }),
    obj({ version: lit(2), ...checkpointFields }, { open: true }),
  ]),
).check;

function parseCheckpoint(data: RuntimeValue): FileCheckpoint | undefined {
  if (!isCheckpointRecord(data) || data.label === "Before rewind") return undefined;
  return data;
}

export function sessionTurnsFromEntries(entries: readonly SessionEntry[]): SessionTurn[] {
  let pendingCheckpoint: FileCheckpoint | undefined;
  let pendingEntryId: string | undefined;
  let index = 0;
  const turns: SessionTurn[] = [];

  for (const entry of entries) {
    if (entry.type === "message" && entry.message.role === "user") {
      index += 1;
      turns.push({
        entryId: entry.id,
        index,
        label: messageContentLabel(entry.message.content),
        timestamp: pendingCheckpoint?.timestamp ?? entry.timestamp,
        ...propertiesWhen(pendingCheckpoint, () => ({ checkpoint: pendingCheckpoint })),
        ...propertiesWhen(pendingEntryId, () => ({ checkpointEntryId: pendingEntryId })),
      });
      pendingCheckpoint = undefined;
      pendingEntryId = undefined;
      continue;
    }
    if (entry.type !== "custom" || entry.customType !== CHECKPOINT_ENTRY) continue;
    const checkpoint = parseCheckpoint(entry.data);
    if (!checkpoint) continue;
    pendingCheckpoint = checkpoint;
    pendingEntryId = entry.id;
  }
  return turns;
}

export type TurnCheckpoint = {
  checkpoint: FileCheckpoint;
  checkpointEntryId: string;
  conversationTargetId: string;
  userTurnIndex: number;
  label: string;
};

export function turnCheckpointsFromEntries(entries: readonly SessionEntry[]): TurnCheckpoint[] {
  return sessionTurnsFromEntries(entries).flatMap((turn) =>
    turn.checkpoint && turn.checkpointEntryId
      ? [
          {
            checkpoint: turn.checkpoint,
            checkpointEntryId: turn.checkpointEntryId,
            conversationTargetId: turn.entryId,
            userTurnIndex: turn.index,
            label: turn.label,
          },
        ]
      : [],
  );
}

export function checkpointAnchorsFromEntries(entries: readonly SessionEntry[]): CheckpointAnchors {
  const commits = new Set<string>();
  const trees = new Set<string>();
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== CHECKPOINT_ENTRY) continue;
    const checkpoint = parseCheckpoint(entry.data);
    if (!checkpoint) continue;
    if (checkpoint.commit) {
      commits.add(checkpoint.commit);
      continue;
    }
    trees.add(checkpoint.worktreeTree);
    if (checkpoint.indexTree) trees.add(checkpoint.indexTree);
  }
  return { commits: [...commits], trees: [...trees] };
}

export async function buildTurnTimeline(
  cwd: string,
  turns: readonly SessionTurn[],
  current: GitSnapshot | undefined,
): Promise<TurnTimelineItem[]> {
  const nextSnapshots: Array<GitSnapshot | undefined> = Array.from({ length: turns.length });
  let following = current;
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    nextSnapshots[index] = following;
    following = turns[index]?.checkpoint ?? following;
  }

  return Promise.all(
    turns.map(async (turn, index) => {
      const next = nextSnapshots[index];
      if (!turn.checkpoint || !next) return { turn };
      const changes = await summarizeChanges(cwd, turn.checkpoint, next).catch(() => undefined);
      return changes ? { turn, changes } : { turn };
    }),
  );
}
