import { AsyncLocalStorage } from "node:async_hooks";

export interface ActivityEntry {
  id: string;
  type: "api" | "fetch";
  startTime: number;
  endTime?: number;

  query?: string;

  url?: string;

  status: number | null;
  error?: string;
}

export interface RateLimitInfo {
  used: number;
  max: number;
  oldestTimestamp: number | null;
  windowMs: number;
}

const activitySession = new AsyncLocalStorage<string>();

export function runWithActivitySession<Result>(sessionId: string, run: () => Result): Result {
  return activitySession.run(sessionId, run);
}

interface ActivityListener {
  readonly sessionId: string;
  readonly callback: () => void;
}

export class ActivityMonitor {
  private readonly entriesBySession = new Map<string | undefined, ActivityEntry[]>();
  private readonly maxEntries = 10;
  private readonly listeners = new Set<ActivityListener>();
  private rateLimitInfo: RateLimitInfo = {
    used: 0,
    max: 10,
    oldestTimestamp: null,
    windowMs: 60000,
  };
  private nextId = 1;

  logStart(partial: Omit<ActivityEntry, "id" | "startTime" | "status">): string {
    const id = `act-${this.nextId++}`;
    const entry: ActivityEntry = {
      ...partial,
      id,
      startTime: Date.now(),
      status: null,
    };
    const sessionId = activitySession.getStore();
    const entries = this.entriesBySession.get(sessionId) ?? [];
    entries.push(entry);
    if (entries.length > this.maxEntries) entries.shift();
    this.entriesBySession.set(sessionId, entries);
    this.notify(sessionId);
    return id;
  }

  logComplete(id: string, status: number): void {
    this.finish(id, (entry) => {
      entry.status = status;
    });
  }

  logError(id: string, error: string): void {
    this.finish(id, (entry) => {
      entry.error = error;
    });
  }

  getEntries(sessionId?: string): readonly ActivityEntry[] {
    return this.entriesBySession.get(sessionId) ?? [];
  }

  getRateLimitInfo(): RateLimitInfo {
    return this.rateLimitInfo;
  }

  updateRateLimit(info: RateLimitInfo): void {
    this.rateLimitInfo = info;
    for (const listener of this.listeners) this.deliver(listener);
  }

  onUpdate(sessionId: string, callback: () => void): () => void {
    const listener: ActivityListener = { sessionId, callback };
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  clear(sessionId: string): void {
    this.entriesBySession.delete(sessionId);
    this.notify(sessionId);
  }

  private finish(id: string, update: (entry: ActivityEntry) => void): void {
    for (const [sessionId, entries] of this.entriesBySession) {
      const entry = entries.find((candidate) => candidate.id === id);
      if (!entry) continue;
      entry.endTime = Date.now();
      update(entry);
      this.notify(sessionId);
      return;
    }
  }

  private notify(sessionId: string | undefined): void {
    for (const listener of this.listeners) {
      if (listener.sessionId === sessionId) this.deliver(listener);
    }
  }

  private deliver(listener: ActivityListener): void {
    try {
      listener.callback();
    } catch {}
  }
}

export const activityMonitor = new ActivityMonitor();
