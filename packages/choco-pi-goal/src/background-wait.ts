import {
  readBackgroundWork,
  type BackgroundWorkKind,
  type BackgroundWorkSnapshot,
} from "@choco-pi/shared/background-work";

import { formatDuration } from "./format.ts";

export const WAITING_FIRST_NOTICE_MS = 10 * 60_000;
export const WAITING_REPEAT_NOTICE_MS = 30 * 60_000;

export interface BackgroundWaitObservation {
  snapshot: BackgroundWorkSnapshot;
  settled: boolean;
  noticeDue: boolean;
}

interface BackgroundWaitDeps {
  getOwnerSessionId: () => string | undefined;
  isGoalActive: () => boolean;
  now: () => number;
}

export type BackgroundWait = ReturnType<typeof createBackgroundWait>;

function emptySnapshot(): BackgroundWorkSnapshot {
  return {
    items: [],
    total: 0,
    counts: { subagent: 0, workflow: 0, notification: 0, shell: 0 },
    oldestStartedAt: null,
  };
}

export function createBackgroundWait(deps: BackgroundWaitDeps) {
  let waitingSince: number | null = null;
  let nextNoticeAt: number | null = null;

  const read = (): BackgroundWorkSnapshot => {
    const owner = deps.getOwnerSessionId();
    return owner === undefined ? emptySnapshot() : readBackgroundWork(owner);
  };

  const reset = (): void => {
    waitingSince = null;
    nextNoticeAt = null;
  };

  const openEpisode = (): void => {
    if (waitingSince !== null) return;
    const now = deps.now();
    waitingSince = now;
    nextNoticeAt = now + WAITING_FIRST_NOTICE_MS;
  };

  const isBusy = (): boolean => read().total > 0;

  const isHolding = (): boolean => {
    if (!isBusy()) return false;
    if (deps.isGoalActive()) openEpisode();
    return true;
  };

  const observe = (): BackgroundWaitObservation => {
    const snapshot = read();
    if (!deps.isGoalActive()) {
      reset();
      return { snapshot, settled: false, noticeDue: false };
    }
    if (snapshot.total === 0) {
      const settled = waitingSince !== null;
      reset();
      return { snapshot, settled, noticeDue: false };
    }
    openEpisode();
    const now = deps.now();
    if (nextNoticeAt === null || now < nextNoticeAt) {
      return { snapshot, settled: false, noticeDue: false };
    }
    let next = nextNoticeAt;
    while (next <= now) next += WAITING_REPEAT_NOTICE_MS;
    nextNoticeAt = next;
    return { snapshot, settled: false, noticeDue: true };
  };

  return { read, isBusy, isHolding, observe, reset };
}

const KIND_LABELS = {
  subagent: ["agent", "agents"],
  workflow: ["workflow", "workflows"],
  notification: ["undelivered notice", "undelivered notices"],
  shell: ["shell", "shells"],
} as const satisfies Record<BackgroundWorkKind, readonly [string, string]>;

const KIND_ORDER: readonly BackgroundWorkKind[] = ["subagent", "workflow", "shell", "notification"];

export function describeBackgroundWorkCounts(counts: Record<BackgroundWorkKind, number>): string {
  const parts: string[] = [];
  for (const kind of KIND_ORDER) {
    const count = counts[kind];
    if (count <= 0) continue;
    const [singular, plural] = KIND_LABELS[kind];
    parts.push(`${count} ${count === 1 ? singular : plural}`);
  }
  return parts.join(", ");
}

export function describeBackgroundWait(
  snapshot: BackgroundWorkSnapshot,
  now: number,
): string | null {
  if (snapshot.total === 0) return null;
  const counts = describeBackgroundWorkCounts(snapshot.counts);
  if (snapshot.oldestStartedAt === null) return counts;
  const seconds = Math.max(0, (now - snapshot.oldestStartedAt) / 1000);
  return `${counts} (${formatDuration(seconds)})`;
}
