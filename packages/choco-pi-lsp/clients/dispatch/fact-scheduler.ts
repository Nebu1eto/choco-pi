import type { FactProvider } from "./fact-provider-types.ts";

interface DependencyGraph {
  inDegree: Map<string, number>;
  dependents: Map<string, Set<string>>;
}

function providersByFact(providers: FactProvider[]): Map<string, FactProvider> {
  const factToProvider = new Map<string, FactProvider>();
  for (const p of providers) {
    for (const key of p.provides) factToProvider.set(key, p);
  }
  return factToProvider;
}

function distinctDependencyIds(
  provider: FactProvider,
  factToProvider: Map<string, FactProvider>,
): string[] {
  const seenDeps = new Set<string>();
  for (const req of provider.requires) {
    const dep = factToProvider.get(req);
    if (dep && dep.id !== provider.id) seenDeps.add(dep.id);
  }
  return [...seenDeps];
}

function buildDependencyGraph(providers: FactProvider[]): DependencyGraph {
  const factToProvider = providersByFact(providers);
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, Set<string>>();

  for (const p of providers) {
    if (!inDegree.has(p.id)) inDegree.set(p.id, 0);
    if (!dependents.has(p.id)) dependents.set(p.id, new Set());
  }

  for (const p of providers) {
    for (const depId of distinctDependencyIds(p, factToProvider)) {
      inDegree.set(p.id, (inDegree.get(p.id) ?? 0) + 1);
      dependents.get(depId)!.add(p.id);
    }
  }
  return { inDegree, dependents };
}

function byId(a: FactProvider, b: FactProvider): number {
  return a.id.localeCompare(b.id);
}

function releaseDependents(
  provider: FactProvider,
  graph: DependencyGraph,
  idToProvider: Map<string, FactProvider>,
): FactProvider[] {
  const released: FactProvider[] = [];
  for (const depId of graph.dependents.get(provider.id) ?? []) {
    const newDegree = (graph.inDegree.get(depId) ?? 0) - 1;
    graph.inDegree.set(depId, newDegree);
    if (newDegree === 0) released.push(idToProvider.get(depId)!);
  }
  return released;
}

export function scheduleProviders(providers: FactProvider[]): FactProvider[] {
  if (providers.length <= 1) return providers.slice();

  const graph = buildDependencyGraph(providers);
  const idToProvider = new Map<string, FactProvider>(providers.map((p) => [p.id, p]));

  let wave = providers.filter((p) => (graph.inDegree.get(p.id) ?? 0) === 0).sort(byId);
  const result: FactProvider[] = [];

  while (wave.length > 0) {
    const nextWave: FactProvider[] = [];
    for (const p of wave) {
      result.push(p);
      nextWave.push(...releaseDependents(p, graph, idToProvider));
    }
    wave = nextWave.sort(byId);
  }

  if (result.length < providers.length) {
    const cycleParticipants = providers
      .filter((p) => !result.includes(p))
      .map((p) => p.id)
      .sort((a, b) => a.localeCompare(b));
    throw new Error(`Cycle detected among FactProviders: ${cycleParticipants.join(", ")}`);
  }

  return result;
}
