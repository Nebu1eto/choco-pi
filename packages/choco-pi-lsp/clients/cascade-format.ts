import type { CascadeNeighborResult, CascadeRun } from "./cascade-types.ts";
import type { LSPDiagnostic } from "./lsp/client.ts";
import { convertLspDiagnostics } from "./dispatch/utils/lsp-diagnostics.ts";
import { toRunnerDisplayPath } from "./dispatch/runner-context.ts";

function cascadeErrorSection(
  cwd: string,
  withErrors: CascadeNeighborResult[],
  noun: string,
  includeReason: boolean | undefined,
): string {
  if (withErrors.length === 0) return "";
  let out = `📐 Cascade errors in ${withErrors.length} ${noun} file(s) — fix before finishing turn:`;
  for (const neighbor of withErrors) {
    const display = toRunnerDisplayPath(cwd, neighbor.filePath);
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
  cwd: string,
  inconclusive: CascadeNeighborResult[],
  noun: string,
): string {
  if (inconclusive.length === 0) return "";
  const files = inconclusive.map(
    (neighbor) => `\n  ${toRunnerDisplayPath(cwd, neighbor.filePath)}`,
  );
  return `⚠️ Cascade diagnostics inconclusive for ${inconclusive.length} ${noun} file(s) — no clean result was confirmed:${files.join("")}`;
}

function cascadeUncoveredSection(
  cwd: string,
  uncovered: CascadeNeighborResult[],
  noun: string,
): string {
  if (uncovered.length === 0) return "";
  const files = uncovered.map((neighbor) => {
    const servers = (neighbor.unconfirmedServerIds ?? []).join(", ");
    return `\n  ${toRunnerDisplayPath(cwd, neighbor.filePath)} (not scanned by ${servers})`;
  });
  return `⚠️ Cascade scanners did not cover ${uncovered.length} ${noun} file(s) — no findings does NOT mean clean here:${files.join("")}`;
}

export function formatCascadeNeighborDiagnostics(
  cwd: string,
  neighbors: CascadeNeighborResult[],
  options: { noun?: string; includeReason?: boolean } = {},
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
    cascadeErrorSection(cwd, withErrors, noun, options.includeReason),
    cascadeInconclusiveSection(cwd, inconclusive, noun),
    cascadeUncoveredSection(cwd, uncovered, noun),
  ]
    .filter((section) => section.length > 0)
    .join("\n");
}

export function buildResolvedFoundCascadeRun(
  cwd: string,
  neighbor: { filePath: string; diagnostics: LSPDiagnostic[] },
): CascadeRun | undefined {
  const { filePath } = neighbor;
  const diagnostics = convertLspDiagnostics(
    neighbor.diagnostics.filter((d) => d.severity === 1),
    filePath,
    { tool: "lsp" },
  );
  if (diagnostics.length === 0) return undefined;
  const neighbors: CascadeNeighborResult[] = [
    { filePath, reason: "references", diagnostics, lspTouched: true },
  ];
  const formatted = formatCascadeNeighborDiagnostics(cwd, neighbors, {
    noun: "cold neighbor",
  });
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
    diagnosticCount: diagnostics.length,
  };
}
