export async function elapsedMs(run: () => void | Promise<void>): Promise<number> {
  const startedAt = performance.now();
  await run();
  return performance.now() - startedAt;
}

export async function fastestAttempt(
  limitMs: number,
  measure: (attempt: number) => Promise<number>,
): Promise<number> {
  let fastest = Number.POSITIVE_INFINITY;
  for (let attempt = 0; attempt < 5 && fastest >= limitMs; attempt++) {
    fastest = Math.min(fastest, await measure(attempt));
  }
  return fastest;
}
