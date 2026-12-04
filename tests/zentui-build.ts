import { isRuntimeRecord, type RuntimeValue } from "../profile/extensions/lib/runtime-values.ts";

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  access,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { registerHooks } from "node:module";
import { dirname, extname, relative, resolve as resolvePath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  resolveZentuiFile,
  type ZentuiLoader,
  type ZentuiModules,
} from "../profile/extensions/review/ui/zentui-frame.ts";
import { hasFunctions, importModuleRecord } from "./helpers/runtime-load.ts";

const REPOSITORY_ROOT = resolvePath(dirname(fileURLToPath(import.meta.url)), "..");
const PINNED_MANIFEST = resolvePath(REPOSITORY_ROOT, "packages/choco-pi-ui/package.json");
const execFileAsync = promisify(execFile);
const COMPLETION_MARKER = ".complete";
const COMPILER_FLAGS = [
  "--ignoreConfig",
  "--target",
  "esnext",
  "--module",
  "esnext",
  "--moduleResolution",
  "bundler",
  "--rewriteRelativeImportExtensions",
  "--noCheck",
  "--skipLibCheck",
];

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

type ZentuiSources = {
  directory: string;
  files: string[];
  contents: Buffer[];
  compilerVersion: string;
};

type ZentuiBuildTarget = {
  compiler: string;
  sources: ZentuiSources;
  cacheRoot: string;
  outDir: string;
  marker: string;
};

async function zentuiManifest(): Promise<string | undefined> {
  if (await pathExists(PINNED_MANIFEST)) return PINNED_MANIFEST;
  return resolveZentuiFile("package.json");
}

async function readZentuiSources(
  directory: string,
  compiler: string,
): Promise<ZentuiSources | undefined> {
  let files: string[];
  let compilerVersion: string;
  try {
    files = (await readdir(directory, { recursive: true }))
      .filter((entry) => entry.endsWith(".ts"))
      .map((entry) => resolvePath(directory, entry))
      .sort();
    ({ stdout: compilerVersion } = await execFileAsync(compiler, ["--version"], {
      cwd: REPOSITORY_ROOT,
      encoding: "utf8",
    }));
  } catch {
    return undefined;
  }
  if (files.length === 0) return undefined;
  try {
    const contents = await Promise.all(files.map(async (source) => readFile(source)));
    return { directory, files, contents, compilerVersion };
  } catch {
    return undefined;
  }
}

function zentuiBuildHash(sources: ZentuiSources): string {
  const hash = createHash("sha256");
  hash.update(sources.compilerVersion);
  hash.update("\0");
  hash.update(COMPILER_FLAGS.join("\0"));
  for (const [index, source] of sources.files.entries()) {
    hash.update("\0");
    hash.update(relative(sources.directory, source));
    hash.update("\0");
    hash.update(sources.contents[index]);
  }
  return hash.digest("hex");
}

function isConcurrentPublish(error: Error): boolean {
  return "code" in error && (error.code === "EEXIST" || error.code === "ENOTEMPTY");
}

async function publishBuild(target: ZentuiBuildTarget, temporaryOutDir: string): Promise<boolean> {
  try {
    await rename(temporaryOutDir, target.outDir);
    return true;
  } catch (error) {
    if (!(error instanceof Error && isConcurrentPublish(error))) throw error;
    await rm(temporaryOutDir, { force: true, recursive: true });
    return pathExists(target.marker);
  }
}

async function buildZentui(target: ZentuiBuildTarget): Promise<boolean> {
  const temporaryOutDir = `${target.outDir}.tmp-${process.pid}`;
  try {
    await mkdir(target.cacheRoot, { recursive: true });
    await rm(temporaryOutDir, { force: true, recursive: true });
    await execFileAsync(
      target.compiler,
      [...COMPILER_FLAGS, ...target.sources.files, "--outDir", temporaryOutDir],
      { cwd: REPOSITORY_ROOT },
    );
    await writeFile(resolvePath(temporaryOutDir, COMPLETION_MARKER), "complete\n");
    return await publishBuild(target, temporaryOutDir);
  } catch {
    await rm(temporaryOutDir, { force: true, recursive: true });
    return false;
  }
}

async function compileZentui(): Promise<string | undefined> {
  const manifest = await zentuiManifest();
  if (!manifest) return undefined;
  const sourceDirectory = resolvePath(dirname(manifest), "extensions/zentui");
  const compiler = resolvePath(REPOSITORY_ROOT, "node_modules/.bin/tsrs");
  if (!(await pathExists(compiler))) return undefined;
  const sources = await readZentuiSources(sourceDirectory, compiler);
  if (!sources) return undefined;
  const cacheRoot =
    process.env.CHOCO_PI_ZENTUI_CACHE_ROOT ??
    resolvePath(REPOSITORY_ROOT, "node_modules/.cache/choco-pi-zentui");
  const outDir = resolvePath(cacheRoot, zentuiBuildHash(sources));
  const marker = resolvePath(outDir, COMPLETION_MARKER);
  if (await pathExists(marker)) return realpath(outDir);

  if (!(await buildZentui({ compiler, sources, cacheRoot, outDir, marker }))) return undefined;
  if (!(await pathExists(resolvePath(outDir, "ui.js")))) return undefined;
  return realpath(outDir);
}

export const ZENTUI_BUILD = await compileZentui();
export const SKIP_WITHOUT_ZENTUI = ZENTUI_BUILD
  ? false
  : "choco-pi-ui could not be compiled for tests";

let hooksRegistered = false;
function registerBuildHooks(buildDirectory: string): void {
  if (hooksRegistered) return;
  hooksRegistered = true;
  registerHooks({
    resolve: (specifier, context, nextResolve) => {
      const parent = context.parentURL;
      if (
        specifier.startsWith(".") &&
        parent?.startsWith("file:") &&
        fileURLToPath(parent).startsWith(buildDirectory)
      ) {
        const target = resolvePath(dirname(fileURLToPath(parent)), specifier);
        if (extname(target) === "") {
          return { url: pathToFileURL(`${target}.js`).href, shortCircuit: true };
        }
      }
      return nextResolve(specifier, context);
    },
  });
}

export async function loadZentuiModule(file: string): Promise<Record<string, RuntimeValue>> {
  if (!ZENTUI_BUILD) throw new Error("choco-pi-ui could not be compiled for tests");
  registerBuildHooks(ZENTUI_BUILD);
  return importModuleRecord(pathToFileURL(resolvePath(ZENTUI_BUILD, file)).href);
}

export const realZentuiLoader: ZentuiLoader = async () => {
  if (!ZENTUI_BUILD) return undefined;
  registerBuildHooks(ZENTUI_BUILD);
  const load = (file: string): Promise<Record<string, RuntimeValue>> =>
    importModuleRecord(pathToFileURL(resolvePath(ZENTUI_BUILD, file)).href);
  const [editor, config, ui, format] = await Promise.all([
    load("minimalist-editor.js"),
    load("config.js"),
    load("ui.js"),
    load("format.js"),
  ]);
  const modules = {
    renderMinimalistFrame: editor.renderMinimalistFrame,
    loadConfig: config.loadConfig,
    renderPolishedEditorFrame: ui.renderPolishedEditorFrame,
    formatProviderLabel: format.formatProviderLabel,
  };
  if (!isZentuiModules(modules)) throw new Error("the compiled zentui build lacks a frame export");
  return modules;
};

const ZENTUI_FRAME_EXPORTS = [
  "renderMinimalistFrame",
  "loadConfig",
  "renderPolishedEditorFrame",
  "formatProviderLabel",
] as const;

function isZentuiModules(candidate: RuntimeValue): candidate is ZentuiModules {
  return hasFunctions(candidate, ZENTUI_FRAME_EXPORTS);
}

export function withEditorConfig(
  loader: ZentuiLoader,
  patch: Record<string, RuntimeValue>,
): ZentuiLoader {
  return async () => {
    const modules = await loader();
    if (!hasFunctions(modules, ["loadConfig"])) return modules;
    return {
      ...modules,
      loadConfig: () => {
        const config = recordOrEmpty(modules.loadConfig());
        const components = recordOrEmpty(config.components);
        const editor = recordOrEmpty(components.editor);
        return {
          ...config,
          components: { ...components, editor: { ...editor, ...patch } },
        };
      },
    };
  };
}

function recordOrEmpty(value: RuntimeValue): Record<string, RuntimeValue> {
  return isRuntimeRecord(value) ? value : {};
}

export function withEditorStyle(loader: ZentuiLoader, style: string): ZentuiLoader {
  return withEditorConfig(loader, { style });
}

export const realBoxZentuiLoader: ZentuiLoader = withEditorStyle(realZentuiLoader, "minimalist");

export const unavailableZentuiLoader: ZentuiLoader = () => Promise.resolve(undefined);
