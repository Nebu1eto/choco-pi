import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { arr, compile, obj, opt, str } from "@earendil-works/pi-schema";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";

export const OUTPUT_PREFIX = "TOOL_SCHEMAS_JSON:";

export type CollectedTool = { source: string; parameters: unknown };
export type CollectedSchemas = {
  tools: Record<string, CollectedTool>;
  failures: Record<string, string>;
};

const packageManifest = compile(
  obj({ pi: opt(obj({ extensions: opt(arr(str())) }, { open: true })) }, { open: true }),
);

async function kind(target: string): Promise<"file" | "dir" | undefined> {
  try {
    const info = await stat(target);
    if (info.isDirectory()) return "dir";
    return info.isFile() ? "file" : undefined;
  } catch {
    return undefined;
  }
}

async function entriesInDirectory(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const name of (await readdir(dir)).sort()) {
    const candidate = path.join(dir, name);
    const candidateKind = await kind(candidate);
    if (candidateKind === "file" && name.endsWith(".ts")) found.push(candidate);
    else if (candidateKind === "dir" && (await kind(path.join(candidate, "index.ts"))) === "file") {
      found.push(path.join(candidate, "index.ts"));
    }
  }
  return found;
}

export async function packageExtensionEntries(root: string): Promise<string[]> {
  const packagesDir = path.join(root, "packages");
  const entries: string[] = [];
  for (const name of (await readdir(packagesDir)).sort()) {
    const manifestPath = path.join(packagesDir, name, "package.json");
    if ((await kind(manifestPath)) !== "file") continue;
    const manifest = packageManifest.validate(JSON.parse(await readFile(manifestPath, "utf8")));
    if (!manifest.ok) throw new Error(`${manifestPath}: invalid package manifest`);
    for (const entry of manifest.value.pi?.extensions ?? []) {
      const resolved = path.resolve(packagesDir, name, entry);
      const resolvedKind = await kind(resolved);
      if (resolvedKind === "dir") entries.push(...(await entriesInDirectory(resolved)));
      else if (resolvedKind === "file") entries.push(resolved);
    }
  }
  return entries;
}

export async function collectToolSchemas(
  root: string,
  agentDir: string,
): Promise<CollectedSchemas> {
  const configured = [
    path.join(root, "profile", "extensions"),
    ...(await packageExtensionEntries(root)),
  ];
  const result = await discoverAndLoadExtensions(configured, root, agentDir);
  const tools: Record<string, CollectedTool> = {};
  for (const extension of result.extensions) {
    const source = path.relative(root, extension.resolvedPath);
    for (const [name, registered] of extension.tools) {
      tools[name] = { source, parameters: registered.definition.parameters };
    }
  }
  const failures: Record<string, string> = {};
  for (const failure of result.errors) {
    failures[path.relative(root, path.resolve(root, failure.path))] = failure.error;
  }
  return { tools, failures };
}

async function main(): Promise<void> {
  const root = process.argv[2];
  const agentDir = process.env.PI_CODING_AGENT_DIR;
  if (!root || !agentDir) {
    process.stderr.write(
      "usage: PI_CODING_AGENT_DIR=<empty dir> node collect-tool-schemas.ts <repo root>\n",
    );
    process.exit(2);
  }
  const watchdog = setTimeout(() => {
    process.stderr.write("collect-tool-schemas: extension loading did not finish within 90s\n");
    process.exit(3);
  }, 90_000);
  const collected = await collectToolSchemas(path.resolve(root), agentDir);
  clearTimeout(watchdog);
  process.stdout.write(`\n${OUTPUT_PREFIX}${JSON.stringify(collected)}\n`, () => process.exit(0));
}

if (import.meta.main) await main();
