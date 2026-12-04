export interface ModelEntry {
  id: string;
  name: string;
  provider: string;
}

export interface ModelRegistry<M extends ModelEntry = ModelEntry> {
  find(provider: string, modelId: string): M | undefined;
  getAll(): M[];
  getAvailable?(): M[];
}

export type ModelResolution<M extends ModelEntry = ModelEntry> =
  | { tag: "resolved"; model: M }
  | { tag: "error"; message: string };

function normalizeModelText(s: string): string {
  return s.toLowerCase().replace(/\./g, "-");
}

function matchesEveryQueryPart(query: string, entry: ModelEntry, id: string, name: string) {
  return query
    .split(/[\s\-/]+/)
    .every(
      (part) =>
        /^\d{8}$/.test(part) ||
        id.includes(part) ||
        name.includes(part) ||
        entry.provider.toLowerCase().includes(part),
    );
}

function modelMatchScore(entry: ModelEntry, query: string): number {
  const id = normalizeModelText(entry.id);
  const name = normalizeModelText(entry.name);
  const full = normalizeModelText(`${entry.provider}/${entry.id}`);
  if (id === query || full === query) return 100;
  if (id.includes(query) || full.includes(query)) return 60 + (query.length / id.length) * 30;
  if (name.includes(query)) return 40 + (query.length / name.length) * 20;
  if (matchesEveryQueryPart(query, entry, id, name)) return 20;
  return 0;
}

function exactModel<M extends ModelEntry>(
  input: string,
  all: M[],
  registry: ModelRegistry<M>,
): M | undefined {
  const availableSet = new Set(all.map((m) => `${m.provider}/${m.id}`.toLowerCase()));
  const slashIdx = input.indexOf("/");
  if (slashIdx === -1 || !availableSet.has(input.toLowerCase())) return undefined;
  return registry.find(input.slice(0, slashIdx), input.slice(slashIdx + 1));
}

function fuzzyModel<M extends ModelEntry>(
  input: string,
  all: M[],
  registry: ModelRegistry<M>,
): M | undefined {
  const query = normalizeModelText(input);
  let bestMatch: M | undefined;
  let bestScore = 0;
  for (const m of all) {
    const score = modelMatchScore(m, query);
    if (score > bestScore) {
      bestScore = score;
      bestMatch = m;
    }
  }
  if (!bestMatch || bestScore < 20) return undefined;
  return registry.find(bestMatch.provider, bestMatch.id);
}

function modelNotFound<M extends ModelEntry>(input: string, all: M[]): ModelResolution<M> {
  const modelList = all
    .map((m) => `  ${m.provider}/${m.id}`)
    .sort()
    .join("\n");
  return {
    tag: "error",
    message: `Model not found: "${input}".\n\nAvailable models:\n${modelList}`,
  };
}

export function resolveModel<M extends ModelEntry>(
  input: string,
  registry: ModelRegistry<M>,
): ModelResolution<M> {
  const all: M[] = registry.getAvailable?.() ?? registry.getAll();
  const exact = exactModel(input, all, registry);
  if (exact) return { tag: "resolved", model: exact };
  const fuzzy = fuzzyModel(input, all, registry);
  if (fuzzy) return { tag: "resolved", model: fuzzy };
  const slashIdx = input.indexOf("/");
  if (slashIdx !== -1) {
    const bare = resolveModel(input.slice(slashIdx + 1), registry);
    if (bare.tag === "resolved") return bare;
  }
  return modelNotFound(input, all);
}
