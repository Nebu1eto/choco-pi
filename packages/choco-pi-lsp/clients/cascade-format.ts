import type { CascadeNeighborResult, CascadeRun } from "./cascade-types.ts";
import type { LSPDiagnostic } from "./lsp/client.ts";
import { convertLspDiagnostics } from "./dispatch/utils/lsp-diagnostics.ts";
import { FS_FAN_OUT_LIMIT, mapBounded } from "./bounded-map.ts";
import { toRunnerDisplayPathAsync } from "./dispatch/runner-context.ts";

type DisplayPathOf = (filePath: string) => string;

interface CascadeFormatOptions {
  noun?: string;
  includeReason?: boolean;
}

function cascadeErrorSection(
  displayPathOf: DisplayPathOf,
  withErrors: CascadeNeighborResult[],
  noun: string,
  includeReason: boolean | undefined,
): string {
  if (withErrors.length === 0) return "";
  let out = `📐 Cascade errors in ${withErrors.length} ${noun} file(s) — fix before finishing turn:`;
  for (const neighbor of withErrors) {
    const display = displayPathOf(neighbor.filePath);
    const reason = includeReason ? ` reason="${neighbor.reason}"` : "";
    out += `\n<diagnostics file="${display}"${reason}>`;
    for (const d of neighbor.diagnostics) {
      const rule = d.rule ? ` rule=${d.rule}` : "";
      out += `\n  line ${d.line ?? 1}, col ${d.column ?? 1}${rule}: ${d.message.split("\n")[0].slice(0, 100)}`;
    }
    out += "\n</diagnostics>";
  }
  return out;
}

function cascadeInconclusiveSection(
  displayPathOf: DisplayPathOf,
  inconclusive: CascadeNeighborResult[],
  noun: string,
): string {
  if (inconclusive.length === 0) return "";
  const files = inconclusive.map((neighbor) => `\n  ${displayPathOf(neighbor.filePath)}`);
  return `⚠️ Cascade diagnostics inconclusive for ${inconclusive.length} ${noun} file(s) — no clean result was confirmed:${files.join("")}`;
}

function cascadeUncoveredSection(
  displayPathOf: DisplayPathOf,
  uncovered: CascadeNeighborResult[],
  noun: string,
): string {
  if (uncovered.length === 0) return "";
  const files = uncovered.map((neighbor) => {
    const servers = (neighbor.unconfirmedServerIds ?? []).join(", ");
    return `\n  ${displayPathOf(neighbor.filePath)} (not scanned by ${servers})`;
  });
  return `⚠️ Cascade scanners did not cover ${uncovered.length} ${noun} file(s) — no findings does NOT mean clean here:${files.join("")}`;
}

function formatNeighborSections(
  displayPathOf: DisplayPathOf,
  neighbors: CascadeNeighborResult[],
  options: CascadeFormatOptions,
): string {
  const withErrors = neighbors.filter((n) => n.diagnostics.length > 0);
  const inconclusive = neighbors.filter(
    (n) => n.inconclusive === true && n.diagnostics.length === 0,
  );
  const uncovered = neighbors.filter(
    (n) =>
      n.diagnostics.length === 0 &&
      n.inconclusive !== true &&
      (n.unconfirmedServerIds?.length ?? 0) > 0,
  );
  if (withErrors.length === 0 && inconclusive.length === 0 && uncovered.length === 0) {
    return "";
  }

  const noun = options.noun ?? "neighbor";
  return [
    cascadeErrorSection(displayPathOf, withErrors, noun, options.includeReason),
    cascadeInconclusiveSection(displayPathOf, inconclusive, noun),
    cascadeUncoveredSection(displayPathOf, uncovered, noun),
  ]
    .filter((section) => section.length > 0)
    .join("\n");
}

export async function formatCascadeNeighborDiagnosticsAsync(
  cwd: string,
  neighbors: CascadeNeighborResult[],
  options: CascadeFormatOptions = {},
): Promise<string> {
  const filePaths = [...new Set(neighbors.map((neighbor) => neighbor.filePath))];
  const displayPaths = await mapBounded(filePaths, FS_FAN_OUT_LIMIT, (filePath) =>
    toRunnerDisplayPathAsync(cwd, filePath),
  );
  const displayByPath = new Map(
    filePaths.map((filePath, index) => [filePath, displayPaths[index]]),
  );
  return formatNeighborSections(
    (filePath) => displayByPath.get(filePath) ?? filePath,
    neighbors,
    options,
  );
}

interface ResolvedFoundNeighbor {
  filePath: string;
  diagnostics: LSPDiagnostic[];
}

function resolvedFoundNeighbors(neighbor: ResolvedFoundNeighbor): CascadeNeighborResult[] {
  const { filePath } = neighbor;
  const diagnostics = convertLspDiagnostics(
    neighbor.diagnostics.filter((d) => d.severity === 1),
    filePath,
    { tool: "lsp" },
  );
  if (diagnostics.length === 0) return [];
  return [{ filePath, reason: "references", diagnostics, lspTouched: true }];
}

function resolvedFoundCascadeRun(
  filePath: string,
  neighbors: CascadeNeighborResult[],
  formatted: string,
): CascadeRun | undefined {
  if (!formatted) return undefined;
  return {
    filePath,
    result: {
      filePath,
      impact: {
        filePath,
        changedSymbols: [],
        directImporters: [],
        directCallers: [],
        neighborFiles: [filePath],
        riskFlags: [],
      },
      neighbors,
      formatted,
    },
    neighborCount: 1,
    diagnosticCount: neighbors[0]?.diagnostics.length ?? 0,
  };
}

export async function buildResolvedFoundCascadeRunAsync(
  cwd: string,
  neighbor: ResolvedFoundNeighbor,
): Promise<CascadeRun | undefined> {
  const neighbors = resolvedFoundNeighbors(neighbor);
  if (neighbors.length === 0) return undefined;
  const formatted = await formatCascadeNeighborDiagnosticsAsync(cwd, neighbors, {
    noun: "cold neighbor",
  });
  return resolvedFoundCascadeRun(neighbor.filePath, neighbors, formatted);
}
