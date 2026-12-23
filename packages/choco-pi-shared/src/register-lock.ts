import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { compile, lit, nullable, num, obj, str, type Static } from "@earendil-works/pi-schema";
import { publishGeneration, readGeneration } from "./generation-register.ts";
import { identifyProcess, isProcessAlive } from "./process-identity.ts";

const LockRecordSchema = obj({
  schema: lit(1),
  holder: nullable(obj({ pid: num(), started: nullable(str()), claim: str() })),
});
type LockRecord = Static<typeof LockRecordSchema>;
const isLockRecord = compile(LockRecordSchema).check;

export type LockRetries = {
  readonly retries: number;
  readonly minTimeout: number;
  readonly maxTimeout: number;
};

export async function acquireRegisterLock(
  directory: string,
  { retries, minTimeout, maxTimeout }: LockRetries,
): Promise<() => Promise<void>> {
  const holder = { ...(await identifyProcess(process.pid)), claim: randomUUID() };
  const held = lockRecordText({ schema: 1, holder });
  const release = () => releaseClaim(directory, holder.claim);
  for (let attempt = 0; ; attempt += 1) {
    const current = await readLock(directory);
    const isFree = current.holder === null || !(await isProcessAlive(current.holder));
    if (isFree && (await publishOrRelease(directory, current.generation, held, release))) {
      return release;
    }
    if (attempt >= retries) {
      const owner = current.holder === null ? "other processes" : `process ${current.holder.pid}`;
      throw new Error(`${directory} is held by ${owner}`);
    }
    await delay(Math.min(minTimeout * 2 ** attempt, maxTimeout));
  }
}

async function publishOrRelease(
  directory: string,
  expected: number,
  held: string,
  release: () => Promise<void>,
): Promise<boolean> {
  try {
    return await publishGeneration(directory, expected, held);
  } catch (error) {
    await release().catch(() => undefined);
    throw error;
  }
}

async function releaseClaim(directory: string, claim: string): Promise<void> {
  const { generation, holder } = await readLock(directory);
  if (holder?.claim !== claim) return;
  await publishGeneration(directory, generation, lockRecordText({ schema: 1, holder: null }));
}

async function readLock(
  directory: string,
): Promise<{ generation: number; holder: LockRecord["holder"] }> {
  const { generation, text } = await readGeneration(directory);
  if (text === undefined) return { generation, holder: null };
  return { generation, holder: parseLockRecord(text, directory).holder };
}

function lockRecordText(record: LockRecord): string {
  return JSON.stringify(record);
}

function parseLockRecord(text: string, directory: string): LockRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${directory} has an unreadable lock record`, { cause: error });
  }
  if (!isLockRecord(parsed)) throw new Error(`${directory} has an unknown lock record`);
  return parsed;
}
