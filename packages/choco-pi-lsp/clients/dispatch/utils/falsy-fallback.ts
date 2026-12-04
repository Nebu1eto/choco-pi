export function nonEmpty(value: string | null | undefined): string | undefined {
  return value === null || value === "" ? undefined : value;
}

export function nonZero(value: number | null | undefined): number | undefined {
  return value === null || value === 0 || Number.isNaN(value) ? undefined : value;
}
