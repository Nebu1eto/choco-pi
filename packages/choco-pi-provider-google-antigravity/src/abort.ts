export function abortRejection(signal: AbortSignal): Promise<never> {
  return new Promise<never>(() => {
    signal.throwIfAborted();
  });
}
