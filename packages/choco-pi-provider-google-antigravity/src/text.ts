export function nonEmptyText(value: string | undefined): string | undefined {
  return value === "" ? undefined : value;
}
