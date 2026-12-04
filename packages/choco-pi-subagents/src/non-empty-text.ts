export function nonEmptyText(text: string | undefined): string | undefined {
  return text === undefined || text === "" ? undefined : text;
}
