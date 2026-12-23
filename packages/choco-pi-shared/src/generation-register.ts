import { randomUUID } from "node:crypto";
import { link, mkdir, open, readdir, readFile, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { errorCode } from "./value-guards.ts";

/** The newest record of a generation register: generation 0 without text when nothing was published yet. */
export type RegisterGeneration = {
  readonly generation: number;
  readonly text: string | undefined;
};

const GENERATION_NAME = /^gen-([1-9]\d*)\.json$/u;
const TEMP_PREFIX = "tmp-";
const TEMP_MAX_AGE_MS = 60 * 60 * 1_000;
const KEPT_GENERATIONS = 8;

/**
 * Reads the newest record in `directory`. A record is always complete, also when its publisher was killed. Only a
 * missing directory counts as empty; every other filesystem error is thrown.
 */
export async function readGeneration(directory: string): Promise<RegisterGeneration> {
  for (;;) {
    const generation = newestGeneration(await listRegister(directory));
    if (generation === 0) return { generation, text: undefined };
    try {
      return { generation, text: await readFile(generationPath(directory, generation), "utf8") };
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
  }
}

/**
 * Publishes `text` as the generation after `expected`, the generation the caller read. Of any number of processes
 * that pass the same `expected`, at most one gets `true`. `true` means the record took effect; a later publisher may
 * already have replaced it. `false` means the record is not the newest: `expected` was outdated, or the record took
 * effect but eight or more later generations replaced it before this call could check. Read again before retrying.
 * A process killed at any point has either published the complete record or nothing. Creates `directory` when needed.
 * Throws on any other filesystem error, also when the filesystem has no hard links. Only an error from the listing
 * after the record was linked leaves the outcome open, so a caller that must know reads the register again.
 */
export async function publishGeneration(
  directory: string,
  expected: number,
  text: string,
): Promise<boolean> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const generation = expected + 1;
  const target = generationPath(directory, generation);
  if (!(await linkCompleteFile(directory, target, text))) return false;
  const names = await listRegister(directory);
  const newestPruned = newestGeneration(names) - KEPT_GENERATIONS;
  if (generation <= newestPruned) {
    await unlinkIfPossible(target);
    return false;
  }
  await Promise.all(names.map((name) => pruneEntry(directory, name, newestPruned)));
  return true;
}

function generationPath(directory: string, generation: number): string {
  return path.join(directory, `gen-${generation}.json`);
}

function generationOf(name: string): number {
  return Number(GENERATION_NAME.exec(name)?.[1] ?? 0);
}

function newestGeneration(names: readonly string[]): number {
  return names.reduce((newest, name) => Math.max(newest, generationOf(name)), 0);
}

async function listRegister(directory: string): Promise<string[]> {
  try {
    return await readdir(directory);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    throw error;
  }
}

async function linkCompleteFile(directory: string, target: string, text: string): Promise<boolean> {
  const temp = path.join(directory, `${TEMP_PREFIX}${process.pid}-${randomUUID()}`);
  try {
    const handle = await open(temp, "wx", 0o600);
    try {
      await handle.writeFile(text, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await link(temp, target);
    return true;
  } catch (error) {
    if (errorCode(error) === "EEXIST") return false;
    throw error;
  } finally {
    await unlinkIfPossible(temp);
  }
}

async function pruneEntry(directory: string, name: string, newestPruned: number): Promise<void> {
  const file = path.join(directory, name);
  const generation = generationOf(name);
  const isPruned = generation > 0 && generation <= newestPruned;
  if (isPruned || (name.startsWith(TEMP_PREFIX) && (await isAbandoned(file)))) {
    await unlinkIfPossible(file);
  }
}

async function isAbandoned(file: string): Promise<boolean> {
  try {
    return (await stat(file)).mtimeMs < Date.now() - TEMP_MAX_AGE_MS;
  } catch {
    return false;
  }
}

async function unlinkIfPossible(file: string): Promise<void> {
  await unlink(file).catch(() => undefined);
}
