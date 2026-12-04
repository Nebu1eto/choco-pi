import { errorMessage } from "@choco-pi/shared/value-guards";

export const SESSION_WAIT_LIMIT_MS = 5_000;

export type SessionDeliveryMode = "queue" | "steer";

export function effectiveSessionDeliveryMode(_requested?: SessionDeliveryMode): "steer" {
  return "steer";
}

export function limitSessionWait(timeoutMs: number): number {
  return Math.max(0, Math.min(SESSION_WAIT_LIMIT_MS, Math.floor(timeoutMs)));
}

export type SessionDeliveryTracker = {
  deliveries: Set<Promise<void>>;
  onError: (error: Error) => void;
};

export function submitSessionDelivery(
  tracker: SessionDeliveryTracker,
  deliver: () => Promise<void>,
): void {
  let delivery: Promise<void>;
  try {
    delivery = deliver();
  } catch (error) {
    tracker.onError(error instanceof Error ? error : new Error(String(error)));
    return;
  }
  tracker.deliveries.add(delivery);
  void delivery.then(
    () => tracker.deliveries.delete(delivery),
    (cause: unknown) => {
      tracker.deliveries.delete(delivery);
      tracker.onError(cause instanceof Error ? cause : new Error(errorMessage(cause)));
    },
  );
}
