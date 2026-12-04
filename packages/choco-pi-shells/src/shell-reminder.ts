import type { CancelScheduledTimer, ShellTimerScheduler } from "./shell-manager.ts";

export const SHELL_REMINDER_TYPE = "shell-reminder";
export const SHELL_REMINDER_INTERVAL_ENV = "CHOCO_PI_SHELL_REMINDER_INTERVAL_MS";
export const DEFAULT_SHELL_REMINDER_INTERVAL_MS = 30 * 60_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export function shellReminderIntervalMs(raw: string | undefined): number {
  if (raw === undefined || !/^[1-9][0-9]*$/.test(raw.trim())) {
    return DEFAULT_SHELL_REMINDER_INTERVAL_MS;
  }
  const parsed = Number(raw.trim());
  return Number.isSafeInteger(parsed) ? parsed : DEFAULT_SHELL_REMINDER_INTERVAL_MS;
}

export function nextReminderAt(startedAt: number, now: number, intervalMs: number): number {
  const elapsedIntervals = Math.floor((now - startedAt) / intervalMs);
  return startedAt + Math.max(1, elapsedIntervals + 1) * intervalMs;
}

export function formatElapsed(elapsedMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1_000));
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  if (minutes > 0) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  return `${seconds}s`;
}

function scheduleUnrefTimeout(callback: () => void, delayMs: number): CancelScheduledTimer {
  const timer = setTimeout(callback, delayMs);
  timer.unref();
  return () => {
    clearTimeout(timer);
  };
}

export interface ShellReminderScheduleOptions {
  intervalMs: number;
  now?: () => number;
  scheduleTimer?: ShellTimerScheduler;
  remind: (shellId: string) => boolean;
}

interface ArmedReminder {
  startedAt: number;
  dueAt: number;
  cancel: CancelScheduledTimer;
}

export class ShellReminderSchedule {
  private readonly intervalMs: number;
  private readonly now: () => number;
  private readonly scheduleTimer: ShellTimerScheduler;
  private readonly remind: (shellId: string) => boolean;
  private readonly armed = new Map<string, ArmedReminder>();
  private stopped = false;

  constructor(options: ShellReminderScheduleOptions) {
    this.intervalMs = options.intervalMs;
    this.now = options.now ?? Date.now;
    this.scheduleTimer = options.scheduleTimer ?? scheduleUnrefTimeout;
    this.remind = options.remind;
  }

  arm(shellId: string, startedAt: number): void {
    if (this.stopped || this.armed.has(shellId)) return;
    this.schedule(shellId, startedAt, nextReminderAt(startedAt, this.now(), this.intervalMs));
  }

  disarm(shellId: string): void {
    this.armed.get(shellId)?.cancel();
    this.armed.delete(shellId);
  }

  isArmed(shellId: string): boolean {
    return this.armed.has(shellId);
  }

  clear(): void {
    for (const reminder of this.armed.values()) reminder.cancel();
    this.armed.clear();
  }

  stop(): void {
    this.stopped = true;
    this.clear();
  }

  private schedule(shellId: string, startedAt: number, dueAt: number): void {
    const delay = Math.min(MAX_TIMER_DELAY_MS, Math.max(0, dueAt - this.now()));
    const reminder: ArmedReminder = {
      startedAt,
      dueAt,
      cancel: () => {},
    };
    this.armed.set(shellId, reminder);
    reminder.cancel = this.scheduleTimer(() => {
      this.wake(shellId, reminder);
    }, delay);
  }

  private wake(shellId: string, reminder: ArmedReminder): void {
    if (this.stopped || this.armed.get(shellId) !== reminder) return;
    this.armed.delete(shellId);
    const now = this.now();
    if (now < reminder.dueAt) {
      this.schedule(shellId, reminder.startedAt, reminder.dueAt);
      return;
    }
    if (!this.remind(shellId)) return;
    if (this.stopped || this.armed.has(shellId)) return;
    this.schedule(
      shellId,
      reminder.startedAt,
      nextReminderAt(reminder.startedAt, this.now(), this.intervalMs),
    );
  }
}
