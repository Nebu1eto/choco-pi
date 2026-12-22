import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parentPort, workerData } from "node:worker_threads";

const [directory = ""] = process.argv.slice(2);
const shared: unknown = workerData;
if (!(shared instanceof SharedArrayBuffer)) throw new Error("the stall gate is missing");
const gate = new Int32Array(shared);

async function exists(file: string): Promise<boolean> {
  return access(file).then(
    () => true,
    () => false,
  );
}

async function releaseOnceFinished(): Promise<void> {
  await writeFile(join(directory, "stalled"), "");
  while (!(await exists(join(directory, "finished")))) await delay(10);
  Atomics.store(gate, 0, 1);
  Atomics.notify(gate, 0);
}

parentPort?.once("message", () => {
  void releaseOnceFinished();
});
