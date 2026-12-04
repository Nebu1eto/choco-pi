import { errorMessage } from "@choco-pi/shared/value-guards";
import {
  InteractiveMode,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type MessageStartEvent,
} from "@earendil-works/pi-coding-agent";
import {
  adoptCheckpoints,
  captureGitSnapshot,
  CheckpointError,
  checkpointRetentionMs,
  headDriftSince,
  pruneCheckpointRefs,
  sessionCheckpointRef,
  type GitSnapshot,
} from "./checkpoints/git-snapshot.ts";
import { restoreTurn } from "./checkpoints/rollback.ts";
import {
  CURRENT_STATE_LABEL,
  PICKER_TITLES,
  pickerModeAction,
  pickerShowsCurrentState,
  renderCheckpointPicker,
  resolvePickerKey,
  TURN_ACTION_LABELS,
  type PickerMode,
  type TurnAction,
} from "./checkpoints/picker.ts";
import {
  buildTurnTimeline,
  CHECKPOINT_ENTRY,
  checkpointAnchorsFromEntries,
  messageContentLabel,
  RESTORE_ENTRY,
  sessionTurnsFromEntries,
  turnCheckpointsFromEntries,
  type FileCheckpoint,
  type SessionTurn,
  type TurnTimelineItem,
} from "./checkpoints/turns.ts";
import { propertiesWhen, type RuntimeValue } from "./lib/runtime-values.ts";

export {
  buildTurnTimeline,
  checkpointAnchorsFromEntries,
  sessionTurnsFromEntries,
  turnCheckpointsFromEntries,
  type FileCheckpoint,
  type SessionTurn,
  type TurnCheckpoint,
  type TurnTimelineItem,
} from "./checkpoints/turns.ts";
export { renderCheckpointPicker, resolvePickerKey, type TurnAction } from "./checkpoints/picker.ts";
export { restoreTurn, type RollbackHost } from "./checkpoints/rollback.ts";
export {
  captureGitSnapshot,
  restoreGitSnapshot,
  type ChangeSummary,
  type GitSnapshot,
} from "./checkpoints/git-snapshot.ts";

const TRANSIENT_NOTICE_INTERVAL_MS = 5 * 60 * 1000;

type CaptureState = {
  sessionId: string;
  ref: string;
  previous?: GitSnapshot;
  activeTurn?: { index: number; timestamp: number };
  disabledReason?: string;
  lastFailure?: string;
  lastNoticeAt?: number;
};

type PickerChoice =
  | {
      kind: "turn";
      turn: SessionTurn;
      action?: TurnAction;
    }
  | { kind: "current" };

function checkpointModeFromArgs(args: string): PickerMode {
  const mode = args.trim();
  return mode === "fork" || mode === "rewind" ? mode : "checkpoint";
}

const SINGLE_ACTION_NOTICES = {
  fork: "/fork only forks. Use /checkpoint to rewind or roll back.",
  rewind: "/rewind only rewinds. Use /checkpoint to roll back or fork.",
} satisfies Record<Exclude<PickerMode, "checkpoint">, string>;

type ForkSelectorHost = {
  session: { prompt: (text: string) => Promise<void> };
};

const CHECKPOINT_PICKER_APPLIED = "__chocoPiCheckpointPickerApplied";

function failureDetail(error: RuntimeValue): string {
  return errorMessage(error);
}

type PickerKey = NonNullable<ReturnType<typeof resolvePickerKey>>;

type CheckpointPicker = {
  mode: PickerMode;
  items: readonly TurnTimelineItem[];
  unavailable: string | undefined;
  action: TurnAction | undefined;
  currentIndex: number | undefined;
  lastIndex: number;
  selectedIndex: number;
  notice: string | undefined;
  done: (choice: PickerChoice | undefined) => void;
  requestRender: () => void;
};

function turnChoice(turn: SessionTurn, action: TurnAction | undefined): PickerChoice {
  return action ? { kind: "turn", turn, action } : { kind: "turn", turn };
}

function turnChoiceLabel(mode: PickerMode, turn: SessionTurn): string {
  const missing = mode === "checkpoint" && !turn.checkpoint ? " (no checkpoint)" : "";
  return `Turn ${turn.index} · ${turn.label}${missing}`;
}

async function selectTargetFromList(
  ctx: ExtensionCommandContext,
  items: readonly TurnTimelineItem[],
  mode: PickerMode,
): Promise<PickerChoice | undefined> {
  const showsCurrent = pickerShowsCurrentState(mode);
  const reversed = items.toReversed();
  const current =
    mode === "checkpoint" ? `${CURRENT_STATE_LABEL} · fork only` : CURRENT_STATE_LABEL;
  const leading = showsCurrent ? [current] : [];
  const choices = [...leading, ...reversed.map(({ turn }) => turnChoiceLabel(mode, turn))];
  const picked = await ctx.ui.select(PICKER_TITLES[mode], choices);
  if (!picked) return undefined;
  if (showsCurrent && picked === current) return { kind: "current" };
  const turn = reversed[choices.indexOf(picked) - leading.length]?.turn;
  if (!turn) return undefined;
  return turnChoice(turn, pickerModeAction(mode));
}

function showPickerNotice(picker: CheckpointPicker, notice: string | undefined): void {
  picker.notice = notice;
  picker.requestRender();
}

function chooseCurrentState(picker: CheckpointPicker, key: PickerKey): void {
  if (key.kind === "choose" || (key.kind === "act" && key.action === "fork")) {
    picker.done({ kind: "current" });
    return;
  }
  showPickerNotice(
    picker,
    "The current state can only be forked; pick an earlier turn to rewind or roll back.",
  );
}

function chooseFocusedTurn(picker: CheckpointPicker, key: PickerKey): void {
  const focused = picker.items[picker.selectedIndex]?.turn;
  if (!focused) return;
  if (key.kind === "choose") {
    picker.done(turnChoice(focused, picker.action));
    return;
  }
  if (key.kind !== "act") return;
  if (key.action === "rollback" && !focused.checkpoint) {
    showPickerNotice(
      picker,
      picker.unavailable ?? "This turn has no file checkpoint, so rollback is unavailable.",
    );
    return;
  }
  picker.done({ kind: "turn", turn: focused, action: key.action });
}

function handlePickerInput(picker: CheckpointPicker, data: string): void {
  const key = resolvePickerKey(data);
  if (!key) return;
  if (key.kind === "cancel") {
    picker.done(undefined);
    return;
  }
  if (key.kind === "move") {
    picker.selectedIndex = Math.min(
      picker.lastIndex,
      Math.max(0, picker.selectedIndex + key.delta),
    );
    picker.requestRender();
    return;
  }
  if (key.kind === "jump") {
    picker.selectedIndex = key.position === "first" ? 0 : picker.lastIndex;
    picker.requestRender();
    return;
  }
  if (picker.mode !== "checkpoint" && key.kind === "act" && key.action !== picker.action) {
    showPickerNotice(picker, SINGLE_ACTION_NOTICES[picker.mode]);
    return;
  }
  if (picker.selectedIndex === picker.currentIndex) chooseCurrentState(picker, key);
  else chooseFocusedTurn(picker, key);
}

function selectTargetInTui(
  ctx: ExtensionCommandContext,
  items: readonly TurnTimelineItem[],
  unavailable: string | undefined,
  mode: PickerMode,
): Promise<PickerChoice | undefined> {
  const currentIndex = pickerShowsCurrentState(mode) ? items.length : undefined;
  const lastIndex = currentIndex ?? items.length - 1;
  return ctx.ui.custom<PickerChoice | undefined>((tui, theme, _keybindings, done) => {
    const picker: CheckpointPicker = {
      mode,
      items,
      unavailable,
      action: pickerModeAction(mode),
      currentIndex,
      lastIndex,
      selectedIndex: mode === "fork" ? lastIndex : Math.max(0, items.length - 1),
      notice: mode === "checkpoint" ? unavailable : undefined,
      done,
      requestRender: () => {
        tui.requestRender();
      },
    };
    return {
      render: (width: number) =>
        renderCheckpointPicker({
          mode,
          items,
          selectedIndex: picker.selectedIndex,
          width,
          theme,
          ...propertiesWhen(picker.notice, () => ({ notice: picker.notice })),
        }),
      invalidate: () => {},
      handleInput: (data: string) => {
        handlePickerInput(picker, data);
      },
    };
  });
}

async function selectTarget(
  ctx: ExtensionCommandContext,
  items: readonly TurnTimelineItem[],
  unavailable: string | undefined,
  mode: PickerMode,
): Promise<PickerChoice | undefined> {
  if (ctx.mode !== "tui") return selectTargetFromList(ctx, items, mode);
  return selectTargetInTui(ctx, items, unavailable, mode);
}

async function chooseAction(
  ctx: ExtensionCommandContext,
  turn: SessionTurn,
): Promise<TurnAction | undefined> {
  const available: TurnAction[] = turn.checkpoint
    ? ["rewind", "rollback", "fork"]
    : ["rewind", "fork"];
  const options = available.map((action) => TURN_ACTION_LABELS[action]);
  const picked = await ctx.ui.select(`Turn ${turn.index} · ${turn.label}`, [...options, "Cancel"]);
  const index = picked ? options.indexOf(picked) : -1;
  return index === -1 ? undefined : available[index];
}

function recordFailure(ctx: ExtensionContext, current: CaptureState, error: RuntimeValue): void {
  const detail = failureDetail(error);
  current.lastFailure = detail;
  if (error instanceof CheckpointError && error.kind === "unsupported") {
    current.disabledReason = detail;
    if (ctx.hasUI) {
      ctx.ui.notify(
        `File checkpoints are off for this session: ${detail} Conversation rewind and fork still work.`,
        "warning",
      );
    }
    return;
  }
  const now = Date.now();
  const quiet =
    current.lastNoticeAt !== undefined && now - current.lastNoticeAt < TRANSIENT_NOTICE_INTERVAL_MS;
  if (!ctx.hasUI || quiet) return;
  current.lastNoticeAt = now;
  ctx.ui.notify(`File checkpoint skipped for this turn: ${detail}`, "warning");
}

function driftNotice(drift: NonNullable<Awaited<ReturnType<typeof headDriftSince>>>): string {
  if (!(drift.commits > 0)) return "HEAD has moved since this turn.";
  const plural = drift.commits === 1 ? "" : "s";
  return `${drift.commits} commit${plural} landed after this turn.`;
}

async function forkAtTurn(ctx: ExtensionCommandContext, turn: SessionTurn): Promise<void> {
  const index = turn.index;
  await ctx.fork(turn.entryId, {
    position: "before",
    withSession: (fresh) =>
      new Promise<void>((resolve) => {
        fresh.ui.notify(`Forked a new session at turn ${index}.`, "info");
        resolve();
      }),
  });
}

async function rewindToTurn(ctx: ExtensionCommandContext, turn: SessionTurn): Promise<void> {
  const navigation = await ctx.navigateTree(turn.entryId, { summarize: false });
  if (navigation.cancelled) return;
  ctx.ui.notify(`Rewound the conversation to turn ${turn.index}. Files were not changed.`, "info");
}

async function forkCurrentState(ctx: ExtensionCommandContext): Promise<void> {
  try {
    const leafId = ctx.sessionManager.getLeafId();
    if (!leafId) {
      ctx.ui.notify("This session has nothing to fork yet.", "warning");
      return;
    }
    await ctx.fork(leafId, {
      position: "at",
      withSession: (fresh) =>
        new Promise<void>((resolve) => {
          fresh.ui.notify("Forked a new session from the current state.", "info");
          resolve();
        }),
    });
  } catch (error) {
    ctx.ui.notify(`${TURN_ACTION_LABELS.fork} failed: ${failureDetail(error)}`, "error");
  }
}

class FileCheckpointRuntime {
  private readonly pi: ExtensionAPI;
  private state: CaptureState | undefined;
  private generation = 0;
  private forkCommandRegistered = false;

  constructor(pi: ExtensionAPI) {
    this.pi = pi;
  }

  private captureState(ctx: ExtensionContext): CaptureState {
    const sessionId = ctx.sessionManager.getSessionId();
    if (!this.state || this.state.sessionId !== sessionId) {
      this.state = { sessionId, ref: sessionCheckpointRef(sessionId) };
    }
    return this.state;
  }

  private async captureNow(
    ctx: ExtensionContext,
    current: CaptureState,
    message: string,
    owner: number,
  ): Promise<{ snapshot: GitSnapshot; reused: boolean } | undefined> {
    if (current.disabledReason) return undefined;
    const cwd = ctx.cwd;
    const ref = current.ref;
    const previous = current.previous;
    try {
      const snapshot = await captureGitSnapshot(cwd, {
        ref,
        message,
        ...propertiesWhen(previous, () => ({ previous })),
      });
      if (owner !== this.generation) return undefined;
      current.previous = snapshot;
      current.lastFailure = undefined;
      return { snapshot, reused: snapshot === previous };
    } catch (error) {
      if (owner !== this.generation) return undefined;
      recordFailure(ctx, current, error);
      return undefined;
    }
  }

  private registerForkCommand(ctx: ExtensionContext): void {
    if (ctx.mode === "tui" || this.forkCommandRegistered) return;
    this.forkCommandRegistered = true;
    this.pi.registerCommand("fork", {
      description: "Fork a new session from an earlier turn or the current state",
      handler: (_args, commandCtx) => this.openPicker(commandCtx, "fork"),
    });
  }

  sessionStart(ctx: ExtensionContext): void {
    this.registerForkCommand(ctx);
    const current = this.captureState(ctx);
    const owner = this.generation;
    const cwd = ctx.cwd;
    const ref = current.ref;
    const entries = ctx.sessionManager.getEntries();
    current.previous = turnCheckpointsFromEntries(entries).at(-1)?.checkpoint;
    void adoptCheckpoints(cwd, {
      ref,
      anchors: checkpointAnchorsFromEntries(entries),
    })
      .catch(() => undefined)
      .then(() => {
        if (owner !== this.generation) return undefined;
        return pruneCheckpointRefs(cwd, {
          maxAgeMs: checkpointRetentionMs(),
          keepRef: ref,
        }).catch(() => undefined);
      });
  }

  turnStart(ctx: ExtensionContext, index: number, timestamp: number): void {
    this.captureState(ctx).activeTurn = { index, timestamp };
  }

  async messageStart(ctx: ExtensionContext, message: MessageStartEvent["message"]): Promise<void> {
    if (message.role !== "user") return;
    const current = this.captureState(ctx);
    const turn = current.activeTurn;
    if (!turn) return;
    const label = messageContentLabel(message.content);
    const owner = this.generation;
    const captured = await this.captureNow(
      ctx,
      current,
      `choco-pi checkpoint turn ${turn.index}`,
      owner,
    );
    if (!captured || captured.reused || owner !== this.generation) return;
    this.pi.appendEntry<FileCheckpoint>(CHECKPOINT_ENTRY, {
      version: 2,
      ...captured.snapshot,
      timestamp: new Date(turn.timestamp).toISOString(),
      turnIndex: turn.index,
      label,
    });
  }

  sessionShutdown(): void {
    this.generation += 1;
    this.state = undefined;
  }

  private async rollbackTurn(
    ctx: ExtensionCommandContext,
    current: CaptureState,
    turn: SessionTurn,
  ): Promise<void> {
    const checkpoint = turn.checkpoint;
    if (!checkpoint) throw new Error("This turn has no file checkpoint.");

    const drift = await headDriftSince(ctx.cwd, checkpoint.head);
    if (drift) {
      const confirmed = await ctx.ui.confirm(
        "Roll back across newer commits?",
        `${driftNotice(drift)} The rollback restores files and the Git index exactly, but leaves HEAD where it is, so the restored state will read as a large diff against the newer commit.`,
      );
      if (!confirmed) return;
    }

    const safety = await captureGitSnapshot(ctx.cwd, {
      ref: current.ref,
      message: "choco-pi checkpoint before rollback",
      ...propertiesWhen(current.previous, () => ({ previous: current.previous })),
    });
    current.previous = safety;

    await restoreTurn(ctx, checkpoint, turn.entryId, safety);
    this.pi.appendEntry(RESTORE_ENTRY, {
      restoredCommit: checkpoint.commit ?? checkpoint.ref,
      safetyCommit: safety.commit ?? safety.ref,
      restoredAt: new Date().toISOString(),
    });
    ctx.ui.notify(
      `Rolled back to turn ${turn.index}. The previous state stays reachable at ${safety.commit?.slice(0, 12) ?? safety.ref}.`,
      "info",
    );
  }

  private async runAction(
    ctx: ExtensionCommandContext,
    current: CaptureState,
    turn: SessionTurn,
    action: TurnAction,
  ): Promise<void> {
    try {
      if (action === "fork") await forkAtTurn(ctx, turn);
      else if (action === "rewind") await rewindToTurn(ctx, turn);
      else await this.rollbackTurn(ctx, current, turn);
    } catch (error) {
      ctx.ui.notify(`${TURN_ACTION_LABELS[action]} failed: ${failureDetail(error)}`, "error");
    }
  }

  async openPicker(ctx: ExtensionCommandContext, mode: PickerMode): Promise<void> {
    if (!ctx.isIdle()) {
      ctx.ui.notify(
        "Waiting for the current response to finish before opening checkpoints.",
        "info",
      );
    }
    await ctx.waitForIdle();
    const turns = sessionTurnsFromEntries(ctx.sessionManager.getBranch());
    if (turns.length === 0) {
      ctx.ui.notify("This session branch has no user turns yet.", "warning");
      return;
    }

    const current = this.captureState(ctx);
    const owner = this.generation;
    const captured = await this.captureNow(ctx, current, "choco-pi checkpoint picker", owner);
    if (owner !== this.generation) return;
    const live = captured?.snapshot;
    const unavailable = live
      ? undefined
      : (current.disabledReason ?? current.lastFailure ?? "File checkpoints are unavailable.");
    const timeline = await buildTurnTimeline(ctx.cwd, turns, live);

    const choice = await selectTarget(ctx, timeline, unavailable, mode);
    if (!choice) return;
    if (choice.kind === "current") {
      await forkCurrentState(ctx);
      return;
    }
    const action = choice.action ?? (await chooseAction(ctx, choice.turn));
    if (!action) return;
    await this.runAction(ctx, current, choice.turn, action);
  }
}

export default function fileCheckpoints(pi: ExtensionAPI): void {
  const runtime = new FileCheckpointRuntime(pi);
  pi.on("session_start", (_event, ctx) => {
    runtime.sessionStart(ctx);
  });
  pi.on("turn_start", (event, ctx) => {
    runtime.turnStart(ctx, event.turnIndex, event.timestamp);
  });
  pi.on("message_start", (event, ctx) => runtime.messageStart(ctx, event.message));
  pi.on("session_shutdown", () => {
    runtime.sessionShutdown();
  });

  pi.registerCommand("checkpoint", {
    description: "Rewind, roll back, or fork at a checkpointed turn, or fork the current state",
    handler: (args, ctx) => runtime.openPicker(ctx, checkpointModeFromArgs(args)),
  });

  pi.registerCommand("rewind", {
    description: "Rewind the conversation to an earlier turn without changing files",
    handler: (_args, ctx) => runtime.openPicker(ctx, "rewind"),
  });

  overrideForkSelector();
}

function overrideForkSelector(): void {
  const prototype = InteractiveMode.prototype;
  const applied: unknown = Object.getOwnPropertyDescriptor(
    prototype,
    CHECKPOINT_PICKER_APPLIED,
  )?.value;
  if (applied) return;
  const openCheckpointPicker = function openCheckpointPicker(this: ForkSelectorHost): void {
    void this.session.prompt("/checkpoint fork");
  };
  Object.defineProperty(prototype, "showUserMessageSelector", { value: openCheckpointPicker });
  Object.defineProperty(prototype, CHECKPOINT_PICKER_APPLIED, {
    configurable: true,
    enumerable: true,
    writable: true,
    value: true,
  });
}
