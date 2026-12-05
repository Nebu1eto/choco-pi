import * as fs from "node:fs";
import * as path from "node:path";

export interface FileStamp {
  readAt: Date;
  mtime: number | undefined;
  ctime: number | undefined;
  size: number | undefined;
}

interface FileTimeState {
  reads: Map<string, Map<string, FileStamp>>;
  locks: Map<string, Promise<void>>;
}

const globalState: FileTimeState = {
  reads: new Map(),
  locks: new Map(),
};

export class FileTime {
  private readonly sessionID: string;

  constructor(sessionID: string) {
    this.sessionID = sessionID;
  }

  read(filePath: string): FileStamp {
    const absolutePath = path.resolve(filePath);
    const stamp = createStamp(absolutePath);
    this.recordStamp(absolutePath, stamp);
    return stamp;
  }

  async readAsync(filePath: string): Promise<FileStamp> {
    const absolutePath = path.resolve(filePath);
    const stamp = await createStampAsync(absolutePath);
    this.recordStamp(absolutePath, stamp);
    return stamp;
  }

  private recordStamp(absolutePath: string, stamp: FileStamp): void {
    let sessionReads = globalState.reads.get(this.sessionID);
    if (!sessionReads) {
      sessionReads = new Map();
      globalState.reads.set(this.sessionID, sessionReads);
    }
    sessionReads.set(absolutePath, stamp);
  }

  get(filePath: string): FileStamp | undefined {
    const absolutePath = path.resolve(filePath);
    const sessionReads = globalState.reads.get(this.sessionID);
    return sessionReads?.get(absolutePath);
  }

  assert(filePath: string): void {
    const absolutePath = path.resolve(filePath);
    const recorded = this.requireRecorded(absolutePath);
    assertUnchanged(absolutePath, recorded, createStamp(absolutePath));
  }

  async assertAsync(filePath: string): Promise<void> {
    const absolutePath = path.resolve(filePath);
    const recorded = this.requireRecorded(absolutePath);
    assertUnchanged(absolutePath, recorded, await createStampAsync(absolutePath));
  }

  private requireRecorded(absolutePath: string): FileStamp {
    const recorded = globalState.reads.get(this.sessionID)?.get(absolutePath);
    if (!recorded) {
      throw new FileTimeError(
        `You must read file ${absolutePath} before modifying it. Use the read tool first.`,
        absolutePath,
        "not-read",
      );
    }
    return recorded;
  }

  hasChanged(filePath: string): boolean {
    const absolutePath = path.resolve(filePath);
    const sessionReads = globalState.reads.get(this.sessionID);
    const recorded = sessionReads?.get(absolutePath);

    if (!recorded) return true;

    return stampChanged(recorded, createStamp(absolutePath));
  }

  async hasChangedAsync(filePath: string): Promise<boolean> {
    const absolutePath = path.resolve(filePath);
    const recorded = globalState.reads.get(this.sessionID)?.get(absolutePath);
    if (!recorded) return true;
    return stampChanged(recorded, await createStampAsync(absolutePath));
  }

  async withLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
    const absolutePath = path.resolve(filePath);

    while (globalState.locks.has(absolutePath)) {
      const existing = globalState.locks.get(absolutePath);
      if (existing) await existing;
    }

    const lockPromise = fn().finally(() => {
      globalState.locks.delete(absolutePath);
    });

    globalState.locks.set(
      absolutePath,
      lockPromise.then(() => {}),
    );
    return lockPromise;
  }

  clear(): void {
    globalState.reads.delete(this.sessionID);
  }

  clearFile(filePath: string): void {
    const absolutePath = path.resolve(filePath);
    const sessionReads = globalState.reads.get(this.sessionID);
    sessionReads?.delete(absolutePath);
  }
}

export class FileTimeError extends Error {
  readonly filePath: string;
  readonly reason: "not-read" | "modified";

  constructor(message: string, filePath: string, reason: "not-read" | "modified") {
    super(message);
    this.name = "FileTimeError";
    this.filePath = filePath;
    this.reason = reason;
  }
}

function createStamp(filePath: string): FileStamp {
  try {
    return stampFromStats(fs.statSync(filePath));
  } catch {
    return missingStamp();
  }
}

async function createStampAsync(filePath: string): Promise<FileStamp> {
  try {
    return stampFromStats(await fs.promises.stat(filePath));
  } catch {
    return missingStamp();
  }
}

function stampFromStats(stats: fs.Stats): FileStamp {
  return {
    readAt: new Date(),
    mtime: stats.mtime.getTime(),
    ctime: stats.ctime.getTime(),
    size: stats.size,
  };
}

function missingStamp(): FileStamp {
  return {
    readAt: new Date(),
    mtime: undefined,
    ctime: undefined,
    size: undefined,
  };
}

function stampChanged(recorded: FileStamp, current: FileStamp): boolean {
  return (
    current.mtime !== recorded.mtime ||
    current.ctime !== recorded.ctime ||
    current.size !== recorded.size
  );
}

function assertUnchanged(absolutePath: string, recorded: FileStamp, current: FileStamp): void {
  if (!stampChanged(recorded, current)) return;
  throw new FileTimeError(
    `File ${absolutePath} has been modified since it was last read.\n` +
      `Last modification: ${new Date(current.mtime ?? Date.now()).toISOString()}\n` +
      `Last read: ${recorded.readAt.toISOString()}\n\n` +
      `Please read the file again before modifying it.`,
    absolutePath,
    "modified",
  );
}

export function createFileTime(sessionID: string): FileTime {
  return new FileTime(sessionID);
}

export function clearAllSessions(): void {
  globalState.reads.clear();
  globalState.locks.clear();
}
