const ABOVE_ANY_SYSTEM_PID = 5_000_000;

export function fixturePid(id: number): number {
  return ABOVE_ANY_SYSTEM_PID + id;
}
