import { createRequire } from "node:module";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ISSUES_URL = "https://github.com/apmantza/choco-pi-lsp/issues";

const CRITICAL_DEPS = [
  "typescript",
  "minimatch",
  "typebox",
  "js-yaml",
  "vscode-jsonrpc",
  "web-tree-sitter",
  "@ast-grep/napi",
];

export interface DepStatus {
  name: string;
  resolved: boolean;
  resolvedPath?: string;
  error?: string;
}

export interface InstallDiagnostics {
  piLensVersion: string;
  runtime: string;
  platform: string;
  packageManager: "npm-hoisted" | "pnpm-symlinked" | "nested" | "unknown";
  pkgDir: string;
  pkgRealDir: string;
  behindSymlink: boolean;
  deps: DepStatus[];
  astGrepCli: boolean;
  grammars: boolean;
  notes: string[];
}

function safe<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

async function safeAsync<T>(fn: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await fn();
  } catch {
    return fallback;
  }
}

async function locateAstGrepCli(): Promise<boolean> {
  const { getToolPath } = await import("./installer/tool-resolution.ts");
  return (await getToolPath("ast-grep")) !== undefined;
}

async function locateGrammars(): Promise<boolean> {
  const { vendoredGrammarsDir } = await import("./grammar-source.ts");
  const { resolvePackagePath } = await import("./package-root.ts");
  const { findGrammarsDir } = await import("./tree-sitter/grammar-loader.ts");
  const dirs = [
    safe(() => vendoredGrammarsDir(), ""),
    safe(() => resolvePackagePath(import.meta.url, "grammars"), ""),
    safe(() => findGrammarsDir(), ""),
  ];
  return dirs.some(
    (dir) => dir !== "" && fs.existsSync(path.join(dir, "tree-sitter-typescript.wasm")),
  );
}

export async function collectInstallDiagnostics(): Promise<InstallDiagnostics> {
  const notes: string[] = [];
  const here = safe(() => path.dirname(fileURLToPath(import.meta.url)), "");
  const pkgDir = safe(() => path.resolve(here, ".."), here);
  let root = pkgDir;
  for (let i = 0; i < 6; i++) {
    if (safe(() => fs.existsSync(path.join(root, "package.json")), false)) break;
    const up = path.dirname(root);
    if (up === root) break;
    root = up;
  }

  const piLensVersion = safe(() => {
    const pj = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    return String(pj.version ?? "unknown");
  }, "unknown");

  const bunRuntime = Object.getOwnPropertyDescriptor(globalThis, "Bun")?.value;
  const bunVersion =
    bunRuntime instanceof Object && "version" in bunRuntime && bunRuntime.version
      ? String(bunRuntime.version)
      : undefined;
  const runtime = bunVersion ? `bun ${bunVersion}` : `node ${process.versions.node}`;
  const platform = `${process.platform}-${process.arch}`;

  const pkgRealDir = safe(() => fs.realpathSync(root), root);
  const behindSymlink = pkgRealDir !== root;
  let packageManager: InstallDiagnostics["packageManager"] = "unknown";
  if (pkgRealDir.includes(`${path.sep}.pnpm${path.sep}`) || behindSymlink) {
    packageManager = "pnpm-symlinked";
  } else if (safe(() => fs.existsSync(path.join(root, "node_modules", "typescript")), false)) {
    packageManager = "nested";
  } else {
    packageManager = "npm-hoisted";
  }

  const deps: DepStatus[] = CRITICAL_DEPS.map((name) => {
    try {
      return { name, resolved: true, resolvedPath: require.resolve(name) };
    } catch (err) {
      return {
        name,
        resolved: false,
        error: `${
          err instanceof Object && "code" in err ? String(err.code ?? "") : ""
        } ${err instanceof Error ? err.message : String(err)}`.trim(),
      };
    }
  });

  const [astGrepCli, grammars] = await Promise.all([
    safeAsync(locateAstGrepCli, false),
    safeAsync(locateGrammars, false),
  ]);

  if (deps.some((d) => !d.resolved)) {
    notes.push(
      "One or more runtime dependencies did not resolve. This is the #285/#335 failure mode — usually a package-manager layout (pnpm symlink store / nested install) the runtime's resolver can't traverse, or an outdated runtime.",
    );
  }
  if (!astGrepCli || !grammars) {
    notes.push(
      "ast-grep CLI and/or tree-sitter grammars were not found where the runtime looks for them. The ast-grep CLI is auto-installed on first use when installs are allowed; otherwise install it on PATH.",
    );
  }

  return {
    piLensVersion,
    runtime,
    platform,
    packageManager,
    pkgDir: root,
    pkgRealDir,
    behindSymlink,
    deps,
    astGrepCli,
    grammars,
    notes,
  };
}

export function formatInstallDiagnostics<T = undefined>(
  diag: InstallDiagnostics,
  cause?: T,
): string {
  const lines: string[] = [];
  lines.push("──────── choco-pi-lsp install diagnostics ────────");
  if (cause) {
    const msg = cause instanceof Error ? cause.message : String(cause);
    lines.push(`LOAD ERROR: ${msg}`);
  }
  lines.push(`choco-pi-lsp:   ${diag.piLensVersion}`);
  lines.push(`runtime:   ${diag.runtime}`);
  lines.push(`platform:  ${diag.platform}`);
  lines.push(`install:   ${diag.packageManager}${diag.behindSymlink ? " (behind symlink)" : ""}`);
  lines.push(`pkg dir:   ${diag.pkgDir}`);
  if (diag.behindSymlink) lines.push(`real dir:  ${diag.pkgRealDir}`);
  lines.push("deps:");
  for (const d of diag.deps) {
    lines.push(`  ${d.resolved ? "ok  " : "FAIL"} ${d.name}${d.error ? ` — ${d.error}` : ""}`);
  }
  lines.push(
    `assets:    ast-grep-cli=${diag.astGrepCli ? "ok" : "MISSING"} grammars=${diag.grammars ? "ok" : "MISSING"}`,
  );
  for (const n of diag.notes) lines.push(`note: ${n}`);
  lines.push(`Please paste this into a report at ${ISSUES_URL}`);
  lines.push("─────────────────────────────────────────────");
  return lines.join("\n");
}
