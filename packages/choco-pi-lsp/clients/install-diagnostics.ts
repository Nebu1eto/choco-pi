import { createRequire } from "node:module";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { readGlobalSlot } from "@choco-pi/shared/symbols";
import { hasErrorCode, isObjectRecord, isString, type LspBoundaryValue } from "./runtime-guards.ts";
import { pathExists } from "./path-exists.ts";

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
  const { findGrammarsDirAsync } = await import("./tree-sitter/grammar-loader.ts");
  const dirs = [
    safe(() => vendoredGrammarsDir(), ""),
    safe(() => resolvePackagePath(import.meta.url, "grammars"), ""),
    await safeAsync(() => findGrammarsDirAsync(), ""),
  ];
  const presence = await Promise.all(
    dirs.map(
      async (dir) =>
        dir !== "" && (await pathExists(path.join(dir, "tree-sitter-typescript.wasm"))),
    ),
  );
  return presence.includes(true);
}

async function findPackageRoot(pkgDir: string): Promise<string> {
  let root = pkgDir;
  for (let i = 0; i < 6; i++) {
    if (await pathExists(path.join(root, "package.json"))) break;
    const up = path.dirname(root);
    if (up === root) break;
    root = up;
  }
  return root;
}

async function readPackageVersion(root: string): Promise<string> {
  return safeAsync(async () => {
    const pj: LspBoundaryValue = JSON.parse(
      await fs.readFile(path.join(root, "package.json"), "utf8"),
    );
    return isObjectRecord(pj) && isString(pj.version) ? pj.version : "unknown";
  }, "unknown");
}

function runtimeLabel(): string {
  const bunRuntime = readGlobalSlot("Bun");
  const bunVersion =
    bunRuntime instanceof Object &&
    "version" in bunRuntime &&
    isString(bunRuntime.version) &&
    bunRuntime.version !== ""
      ? bunRuntime.version
      : undefined;
  return bunVersion ? `bun ${bunVersion}` : `node ${process.versions.node}`;
}

async function detectPackageManager(
  root: string,
  pkgRealDir: string,
  behindSymlink: boolean,
): Promise<InstallDiagnostics["packageManager"]> {
  if (pkgRealDir.includes(`${path.sep}.pnpm${path.sep}`) || behindSymlink) {
    return "pnpm-symlinked";
  }
  if (await pathExists(path.join(root, "node_modules", "typescript"))) {
    return "nested";
  }
  return "npm-hoisted";
}

function resolveDependency(name: string): DepStatus {
  try {
    return { name, resolved: true, resolvedPath: require.resolve(name) };
  } catch (err) {
    return {
      name,
      resolved: false,
      error: `${hasErrorCode(err) ? (err.code ?? "") : ""} ${
        err instanceof Error ? err.message : String(err)
      }`.trim(),
    };
  }
}

function installNotes(deps: DepStatus[], astGrepCli: boolean, grammars: boolean): string[] {
  const notes: string[] = [];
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
  return notes;
}

export async function collectInstallDiagnostics(): Promise<InstallDiagnostics> {
  const here = safe(() => path.dirname(fileURLToPath(import.meta.url)), "");
  const pkgDir = safe(() => path.resolve(here, ".."), here);
  const root = await findPackageRoot(pkgDir);
  const piLensVersion = await readPackageVersion(root);
  const runtime = runtimeLabel();
  const platform = `${process.platform}-${process.arch}`;
  const pkgRealDir = await safeAsync(() => fs.realpath(root), root);
  const behindSymlink = pkgRealDir !== root;
  const packageManager = await detectPackageManager(root, pkgRealDir, behindSymlink);
  const deps = CRITICAL_DEPS.map(resolveDependency);
  const [astGrepCli, grammars] = await Promise.all([
    safeAsync(locateAstGrepCli, false),
    safeAsync(locateGrammars, false),
  ]);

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
    notes: installNotes(deps, astGrepCli, grammars),
  };
}

export function formatInstallDiagnostics(diag: InstallDiagnostics, cause?: unknown): string {
  const lines: string[] = [];
  lines.push("──────── choco-pi-lsp install diagnostics ────────");
  const causeMessage = cause instanceof Error ? cause.message : String(cause);
  if (cause) {
    lines.push(`LOAD ERROR: ${causeMessage}`);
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
