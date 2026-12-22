import assert from "node:assert/strict";
import test from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { RuntimeValue } from "../profile/extensions/lib/runtime-values.ts";
import {
  checkpointAnchorsFromEntries,
  renderCheckpointPicker,
  resolvePickerKey,
  restoreTurn,
  sessionTurnsFromEntries,
  turnCheckpointsFromEntries,
  type GitSnapshot,
  type SessionTurn,
} from "../profile/extensions/file-checkpoints.ts";
import { StubTheme } from "./review-safety-fakes.ts";

class PlainTheme extends StubTheme {
  override italic(text: string): string {
    return text;
  }
}

const plainTheme = new PlainTheme();

const checkpoint = {
  version: 2 as const,
  ref: "refs/choco-pi/checkpoints/session",
  commit: "commit-1",
  indexTree: "index-tree",
  indexBlob: "index-blob",
  worktreeTree: "worktree-tree",
  head: "head-commit",
  timestamp: "2026-08-13T00:00:00.000Z",
  turnIndex: 0,
  label: "First prompt",
};

const ENTRY_TIMESTAMP = "2026-08-13T00:00:00.000Z";

function checkpointEntry(id: string, data: RuntimeValue): SessionEntry {
  return {
    type: "custom",
    id,
    parentId: null,
    timestamp: ENTRY_TIMESTAMP,
    customType: "choco-pi:file-checkpoint",
    data,
  };
}

function userEntry(id: string, content: string): SessionEntry {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: ENTRY_TIMESTAMP,
    message: { role: "user", content, timestamp: 0 },
  };
}

function assistantEntry(id: string): SessionEntry {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: ENTRY_TIMESTAMP,
    message: {
      role: "assistant",
      content: [],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "test-model",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: 0,
    },
  };
}

test("turns pair the latest pre-prompt checkpoint with each user message", () => {
  const entries = [
    checkpointEntry("checkpoint-1", checkpoint),
    userEntry("user-1", "First prompt"),
    assistantEntry("assistant-1"),
    checkpointEntry("mid-turn", { ...checkpoint, commit: "mid-turn" }),
    checkpointEntry("checkpoint-2", { ...checkpoint, commit: "commit-2", label: "Second prompt" }),
    userEntry("user-2", "Second prompt"),
    checkpointEntry("trailing", { ...checkpoint, commit: "trailing" }),
  ];

  assert.deepEqual(
    sessionTurnsFromEntries(entries).map((turn) => [turn.entryId, turn.checkpoint?.commit]),
    [
      ["user-1", "commit-1"],
      ["user-2", "commit-2"],
    ],
  );
});

test("turns without a checkpoint stay selectable", () => {
  const entries = [
    userEntry("user-1", "No checkpoint"),
    checkpointEntry("checkpoint-2", checkpoint),
    userEntry("user-2", "Checkpointed"),
  ];

  const turns = sessionTurnsFromEntries(entries);
  assert.deepEqual(
    turns.map((turn) => [turn.index, turn.label, turn.checkpoint !== undefined]),
    [
      [1, "No checkpoint", false],
      [2, "Checkpointed", true],
    ],
  );
  assert.deepEqual(
    turnCheckpointsFromEntries(entries).map((item) => item.conversationTargetId),
    ["user-2"],
    "the review adapter only sees checkpointed turns",
  );
});

test("checkpoints written before the index blob existed still load", () => {
  const legacy = {
    version: 1 as const,
    ref: "refs/choco-pi/checkpoints/session-turn-1",
    indexTree: "index-tree",
    worktreeTree: "worktree-tree",
    timestamp: "2026-08-13T00:00:00.000Z",
    turnIndex: 0,
    label: "Legacy prompt",
  };
  const entries = [checkpointEntry("checkpoint-1", legacy), userEntry("user-1", "Legacy prompt")];

  const [turn] = sessionTurnsFromEntries(entries);
  assert.equal(turn?.checkpoint?.worktreeTree, "worktree-tree");
  assert.equal(turn?.checkpoint?.indexBlob, undefined);
});

test("anchors cover every checkpoint in the file, including abandoned branches", () => {
  const legacy = {
    version: 1 as const,
    ref: "refs/choco-pi/checkpoints/old",
    indexTree: "legacy-index-tree",
    worktreeTree: "legacy-worktree-tree",
    timestamp: "2026-08-13T00:00:00.000Z",
    turnIndex: 0,
    label: "Legacy prompt",
  };
  const entries = [
    checkpointEntry("c1", checkpoint),
    userEntry("user-1", "kept"),
    checkpointEntry("c2", { ...checkpoint, commit: "abandoned-commit" }),
    checkpointEntry("c3", legacy),
  ];

  assert.deepEqual(checkpointAnchorsFromEntries(entries), {
    commits: ["commit-1", "abandoned-commit"],
    trees: ["legacy-worktree-tree", "legacy-index-tree"],
  });
});

test("the picker maps its action keys and navigation keys", () => {
  assert.deepEqual(resolvePickerKey("r"), { kind: "act", action: "rewind" });
  assert.deepEqual(resolvePickerKey("b"), { kind: "act", action: "rollback" });
  assert.deepEqual(resolvePickerKey("f"), { kind: "act", action: "fork" });
  assert.deepEqual(resolvePickerKey("R"), { kind: "act", action: "rewind" });
  assert.deepEqual(resolvePickerKey("\u001b[27;2;66~"), { kind: "act", action: "rollback" });
  assert.deepEqual(resolvePickerKey("\u001b[102u"), { kind: "act", action: "fork" });
  assert.equal(resolvePickerKey("\u001b[27;5;114~"), undefined);
  assert.deepEqual(resolvePickerKey("\r"), { kind: "choose" });
  assert.deepEqual(resolvePickerKey("\u001b"), { kind: "cancel" });
  assert.deepEqual(resolvePickerKey("\u001b[A"), { kind: "move", delta: -1 });
  assert.deepEqual(resolvePickerKey("\u001b[B"), { kind: "move", delta: 1 });
  assert.equal(resolvePickerKey("z"), undefined);
});

test("the picker lists prompts, change counts, and every available action", () => {
  const turn: SessionTurn = {
    entryId: "user-1",
    index: 1,
    label: "First prompt",
    timestamp: checkpoint.timestamp,
    checkpoint,
    checkpointEntryId: "checkpoint-1",
  };
  const screen = renderCheckpointPicker({
    mode: "checkpoint",
    items: [{ turn, changes: { added: 10, deleted: 1, files: 2 } }],
    selectedIndex: 0,
    width: 100,
    theme: plainTheme,
  }).join("\n");

  assert.match(screen, /Checkpoints/);
  assert.match(screen, /❯ First prompt/);
  assert.match(screen, /2 files \+10 -1/);
  assert.match(screen, /r rewind · b rollback · f fork · Enter choose · Esc cancel/);
});

test("the picker marks a turn with no checkpoint and shows the reason", () => {
  const turn: SessionTurn = {
    entryId: "user-1",
    index: 1,
    label: "First prompt",
    timestamp: checkpoint.timestamp,
  };
  const screen = renderCheckpointPicker({
    mode: "checkpoint",
    items: [{ turn }],
    selectedIndex: 0,
    width: 100,
    theme: plainTheme,
    notice: "No Git repository with a working tree.",
  }).join("\n");

  assert.match(screen, /No checkpoint/);
  assert.match(screen, /No Git repository with a working tree\./);
});

test("the checkpoint and fork pickers end with a current-state row; rewind has none", () => {
  const turn: SessionTurn = {
    entryId: "user-1",
    index: 1,
    label: "First prompt",
    timestamp: checkpoint.timestamp,
  };
  const render = (mode: "checkpoint" | "fork" | "rewind", selectedIndex: number) =>
    renderCheckpointPicker({
      mode,
      items: [{ turn }],
      selectedIndex,
      width: 100,
      theme: plainTheme,
    }).join("\n");

  const checkpointScreen = render("checkpoint", 1);
  assert.match(checkpointScreen, /  First prompt[\s\S]*❯ Current state/);
  assert.match(checkpointScreen, /fork only/);

  const forkScreen = render("fork", 1);
  assert.match(forkScreen, /^│ Fork /m);
  assert.match(forkScreen, /❯ Current state/);
  assert.match(forkScreen, /↑↓ navigate · Enter fork · Esc cancel/);

  const rewindScreen = render("rewind", 0);
  assert.match(rewindScreen, /^│ Rewind /m);
  assert.match(rewindScreen, /❯ First prompt/);
  assert.doesNotMatch(rewindScreen, /Current state/);
  assert.match(rewindScreen, /↑↓ navigate · Enter rewind · Esc cancel/);
});

const safety: GitSnapshot = {
  ref: "safety",
  commit: "safety-commit",
  worktreeTree: "safety-worktree",
  indexBlob: "safety-index",
};

test("a rollback puts files back when the conversation move is cancelled", async () => {
  const restores: string[] = [];

  await assert.rejects(
    restoreTurn(
      { cwd: "/repo", navigateTree: () => Promise.resolve({ cancelled: true }) },
      checkpoint,
      "user-1",
      safety,
      (_cwd: string, snapshot: GitSnapshot) => {
        restores.push(snapshot.worktreeTree);
        return Promise.resolve({ keptRepositories: [], keptFiles: [] });
      },
    ),
    /Conversation rewind was cancelled/,
  );
  assert.deepEqual(restores, [checkpoint.worktreeTree, safety.worktreeTree]);
});

test("a rollback restores files before moving the conversation, without summarizing", async () => {
  const events: string[] = [];

  await restoreTurn(
    {
      cwd: "/repo",
      navigateTree: (targetId: string, options?: { summarize?: boolean }) => {
        events.push(`navigate:${targetId}:${String(options?.summarize)}`);
        return Promise.resolve({ cancelled: false });
      },
    },
    checkpoint,
    "user-1",
    safety,
    (_cwd: string, snapshot: GitSnapshot) => {
      events.push(`restore:${snapshot.worktreeTree}`);
      return Promise.resolve({ keptRepositories: [], keptFiles: [] });
    },
  );

  assert.deepEqual(events, [`restore:${checkpoint.worktreeTree}`, "navigate:user-1:false"]);
});
