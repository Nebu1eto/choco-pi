export const FS_FAN_OUT_LIMIT = 8;

export async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  map: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  const pending = items.entries();
  const worker = async (): Promise<void> => {
    for (const [index, item] of pending) {
      results[index] = await map(item, index);
    }
  };
  const workerCount = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: workerCount }, worker));
  return results;
}

export async function filterBounded<T>(
  items: readonly T[],
  limit: number,
  keep: (item: T) => Promise<boolean>,
): Promise<T[]> {
  const verdicts = await mapBounded(items, limit, keep);
  return items.filter((_, index) => verdicts[index]);
}
