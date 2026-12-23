import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { compile, obj, str } from "@earendil-works/pi-schema";

export const CHECKERS = ["tlc", "tla-ts"] as const;

export type Checker = (typeof CHECKERS)[number];

const EMULATED_TLC = "1.7.4";

const packageManifest = compile(
  obj({ bin: obj({ tla: str({ minLength: 1 }) }, { open: true }) }, { open: true }),
);

export class TlaTsMissingError extends Error {}

export async function resolveTlaTsCli(specFile: string): Promise<string> {
  let manifestFile: string;
  try {
    manifestFile = createRequire(specFile).resolve("tla/package.json");
  } catch {
    throw new TlaTsMissingError(
      `the npm package tla (TLA-ts) is not installed for ${specFile}; add it to the project's devDependencies with an exact version`,
    );
  }
  const manifest: unknown = JSON.parse(await readFile(manifestFile, "utf8"));
  if (!packageManifest.check(manifest))
    throw new TlaTsMissingError(`${manifestFile} does not declare the tla command`);
  return path.join(path.dirname(manifestFile), manifest.bin.tla);
}

export function tlaTsLauncher(cli: string, heapMb: number): string[] {
  return [`--max-old-space-size=${heapMb}`, cli, `-Dtla-ts.tlc=${EMULATED_TLC}`];
}
