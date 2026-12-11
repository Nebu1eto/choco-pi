export const TOOL_NAME_KEY_SOURCE = "(name)=>name.toLowerCase().replace(/[^a-z0-9]/g,'')";

export function toolNameKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export type ToolNameMatch =
  | { readonly kind: "exact"; readonly name: string }
  | { readonly kind: "alias"; readonly name: string }
  | { readonly kind: "ambiguous"; readonly names: readonly string[] }
  | { readonly kind: "none" };

export function matchToolName(requested: string, names: Iterable<string>): ToolNameMatch {
  const unique = new Set(names);
  if (unique.has(requested)) return { kind: "exact", name: requested };
  const key = toolNameKey(requested);
  if (key === "") return { kind: "none" };
  const matches = [...unique]
    .filter((name) => toolNameKey(name) === key)
    .sort((left, right) => left.localeCompare(right));
  const [only] = matches;
  if (matches.length === 1 && only !== undefined) return { kind: "alias", name: only };
  return matches.length > 1 ? { kind: "ambiguous", names: matches } : { kind: "none" };
}
