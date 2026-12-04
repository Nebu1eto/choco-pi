const CANCEL_MESSAGE = "Login cancelled";
const TIMEOUT_MESSAGE = "Device flow timed out";
const SLOW_DOWN_TIMEOUT_MESSAGE =
  "Device flow timed out after one or more slow_down responses. This is often caused by clock drift in WSL or VM environments. Please sync or restart the VM clock and try again.";
const MINIMUM_INTERVAL_MS = 1000;
const DEFAULT_POLL_INTERVAL_SECONDS = 5;
const SLOW_DOWN_INTERVAL_INCREMENT_MS = 5000;

export type OAuthDeviceCodePollResult<T> =
  | { status: "pending" }
  | { status: "slow_down"; intervalSeconds?: number }
  | { status: "failed"; message: string }
  | { status: "complete"; value: T };

type OAuthDeviceCodePollOptions<T> = {
  intervalSeconds?: number;
  expiresInSeconds?: number;
  waitBeforeFirstPoll?: boolean;
  poll: () => Promise<OAuthDeviceCodePollResult<T>>;
  signal?: AbortSignal;
};

function abortableSleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error(CANCEL_MESSAGE));
      return;
    }

    const onAbort = () => {
      clearTimeout(timeout);
      reject(new Error(CANCEL_MESSAGE));
    };
    const timeout = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function pollDeadline(expiresInSeconds: number | undefined): number {
  return expiresInSeconds === undefined
    ? Number.POSITIVE_INFINITY
    : Date.now() + expiresInSeconds * 1000;
}

function slowedPollInterval(intervalSeconds: number | undefined, intervalMs: number): number {
  if (intervalSeconds !== undefined && Number.isFinite(intervalSeconds) && intervalSeconds > 0) {
    return Math.max(MINIMUM_INTERVAL_MS, Math.floor(intervalSeconds * 1000));
  }
  return Math.max(MINIMUM_INTERVAL_MS, intervalMs + SLOW_DOWN_INTERVAL_INCREMENT_MS);
}

export async function pollOAuthDeviceCodeFlow<T>(
  options: OAuthDeviceCodePollOptions<T>,
): Promise<T> {
  const deadline = pollDeadline(options.expiresInSeconds);
  let intervalMs = Math.max(
    MINIMUM_INTERVAL_MS,
    Math.floor((options.intervalSeconds ?? DEFAULT_POLL_INTERVAL_SECONDS) * 1000),
  );

  let slowDownResponses = 0;
  if (options.waitBeforeFirstPoll) {
    const remainingMs = deadline - Date.now();
    if (remainingMs > 0) {
      await abortableSleep(Math.min(intervalMs, remainingMs), options.signal);
    }
  }

  while (Date.now() < deadline) {
    if (options.signal?.aborted) throw new Error(CANCEL_MESSAGE);

    const result = await options.poll();
    if (result.status === "complete") return result.value;
    if (result.status === "failed") throw new Error(result.message);
    if (result.status === "slow_down") {
      slowDownResponses += 1;
      intervalMs = slowedPollInterval(result.intervalSeconds, intervalMs);
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    await abortableSleep(Math.min(intervalMs, remainingMs), options.signal);
  }

  throw new Error(slowDownResponses > 0 ? SLOW_DOWN_TIMEOUT_MESSAGE : TIMEOUT_MESSAGE);
}
