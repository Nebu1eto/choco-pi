export const EXCLUDED_DIRS = [
  "node_modules",
  ".git",
  "dist",
  "build",
  ".turbo",
  ".cache",
  "target",
  "out",
  ".parcel-cache",
  ".svelte-kit",
  ".nuxt",
  ".yarn",
  ".pnpm-store",
  ".gradle",
  ".next",
  ".choco-pi-lsp",
  ".pi",
  ".ruff_cache",
  ".worktrees",
  ".claude",
  ".codex",
  ".rescue",
  ".agents",
  ".gstack",
  ".superpowers",
  ".guardrails",
  ".playwright-cli",
  ".playwright-mcp",
  ".vscode",
  "venv",
  ".venv",
  "coverage",
  "__pycache__",
  ".tox",
  ".pytest_cache",
  "*.dSYM",
  "vendor",
  "third_party",
  "third-party",
  "vendors",
];

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

export function isExcludedDirName(dirName: string, extraPatterns: string[] = []): boolean {
  const candidate = dirName.trim();
  if (!candidate) return false;

  const patterns = [...EXCLUDED_DIRS, ...extraPatterns]
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  const candidateLower = candidate.toLowerCase();

  for (const pattern of patterns) {
    const patLower = pattern.toLowerCase();
    if (!patLower.includes("*") && !patLower.includes("?")) {
      if (candidateLower === patLower) return true;
      continue;
    }
    if (globToRegExp(pattern).test(candidate)) return true;
  }

  return false;
}
