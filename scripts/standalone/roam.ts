import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { arr, compile, obj, str } from "@earendil-works/pi-schema";

import { roamVersionProblem } from "../../packages/choco-pi-roam/roam-target.ts";
import { APP_ROOT } from "./bootstrap.ts";
import { type RoamAction, UsageError } from "./contract.ts";

const runFile = promisify(execFile);

export type RoamOptions = {
  action: RoamAction;
  command?: string | undefined;
  pi?: string | undefined;
  dir?: string | undefined;
};

const checkSources = compile(
  obj({ sources: arr(obj({ source: str() }, { open: true })) }, { open: true }),
).check;

async function isExecutable(file: string): Promise<boolean> {
  try {
    await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function findRoam(command: string | undefined): Promise<string> {
  if (command !== undefined) {
    const file = path.resolve(command);
    if (await isExecutable(file)) return file;
    throw new Error(`${file} is not an executable file`);
  }
  for (const directory of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    const file = path.join(directory, "pi-roam");
    if (await isExecutable(file)) return file;
  }
  throw new Error(
    "pi-roam is not on PATH. Install Pi Roam first (npm install --global @earendil-works/pi-roam), or name it with --command FILE.",
  );
}

async function roamVersion(roam: string): Promise<string | undefined> {
  const { stdout } = await runFile(roam, ["--version"], { timeout: 30_000 });
  return /\d+\.\d+\.\d+\S*/.exec(stdout)?.[0];
}

function target(options: RoamOptions): string[] {
  if (options.pi !== undefined && options.dir !== undefined)
    throw new UsageError("use --pi or --dir, not both");
  if (options.pi !== undefined) return ["--pi", options.pi];
  if (options.dir !== undefined) return ["--dir", path.resolve(options.dir)];
  return [];
}

function runRoam(roam: string, args: readonly string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(roam, args, { stdio: ["ignore", "inherit", "inherit"] });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`pi-roam ${args.join(" ")} ended with status ${code ?? "unknown"}`));
    });
  });
}

function sourceKeys(output: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch (error) {
    throw new Error("pi-roam plugin sources --json printed no JSON", { cause: error });
  }
  if (!checkSources(parsed)) throw new Error("pi-roam plugin sources --json has an unknown shape");
  return parsed.sources.map((listed) => listed.source);
}

async function isInstalled(roam: string, pi: readonly string[], source: string): Promise<boolean> {
  const { stdout } = await runFile(roam, [...pi, "plugin", "sources", "--json"], {
    timeout: 90_000,
  });
  return sourceKeys(stdout).includes(`dir:${source}`);
}

export async function roamCommand(options: RoamOptions): Promise<void> {
  const pi = target(options);
  const roam = await findRoam(options.command);
  const source = await realpath(path.join(APP_ROOT, "packages", "choco-pi-roam"));
  if (options.action === "remove") {
    await runRoam(roam, [...pi, "plugin", "remove", source]);
    return;
  }
  const version = await roamVersion(roam);
  const problem = roamVersionProblem(version);
  if (options.action === "install") {
    if (problem !== undefined) throw new Error(problem);
    await runRoam(roam, [...pi, "plugin", "install", source, "--yes"]);
    return;
  }
  const lines = [
    `pi_roam=${version ?? "unknown"}${problem === undefined ? "" : " (unsupported)"}`,
    `command=${roam}`,
    `source=${source}`,
    `installed=${(await isInstalled(roam, pi, source)) ? "yes" : "no"}`,
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
}
