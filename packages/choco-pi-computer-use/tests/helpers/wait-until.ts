const POLL_MS = 5;
const TIMEOUT_MS = 5_000;

export async function waitUntil(condition: string, holds: () => boolean): Promise<void> {
  const deadline = Date.now() + TIMEOUT_MS;
  while (!holds()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting until " + condition);
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}
