import { spawn } from "node:child_process";
import { constants } from "node:fs";
import {
  access,
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { arr, compile, lit, obj, str, type Static } from "@earendil-works/pi-schema";

const CHECKOUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const LAUNCHER = path.join(CHECKOUT, "bin", "choco-pi");
const ROAM_MANIFEST = path.join(
  CHECKOUT,
  "packages/choco-pi-roam/node_modules/@earendil-works/pi-roam/package.json",
);
const DEFAULT_ROOT = path.join(homedir(), ".choco-pi-roam-e2e");
const MARKER = "roam-e2e.json";
const PORT = "18899";

const MarkerSchema = obj({ schema: lit(1), checkout: str(), copied: arr(str()) });
type Marker = Static<typeof MarkerSchema>;
const isMarker = compile(MarkerSchema).check;
const hasVersion = compile(obj({ version: str() }, { open: true })).check;

const root = path.resolve(process.env.CHOCO_PI_ROAM_E2E_ROOT ?? DEFAULT_ROOT);
const at = (...parts: string[]): string => path.join(root, ...parts);
const agentDir = at("choco", "agent");
const roamCli = at("app", "node_modules", ".bin", "pi-roam");

async function exists(file: string): Promise<boolean> {
  try {
    await access(file, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function environment(): NodeJS.ProcessEnv {
  const inherited = Object.entries(process.env).filter(
    ([name]) => !name.startsWith("PI_") && !name.startsWith("CHOCO_PI_"),
  );
  return {
    ...Object.fromEntries(inherited),
    HOME: at("home"),
    CHOCO_PI_HOME: at("choco"),
    PI_CU_SOCKET_PATH: at("no-helper.sock"),
  };
}

function run(command: string, args: readonly string[], cwd = root): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env: environment(), stdio: "inherit" });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} ${args.join(" ")} ended with status ${code ?? "unknown"}`));
    });
  });
}

async function readMarker(): Promise<Marker> {
  const file = at(MARKER);
  const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
  if (!isMarker(parsed)) throw new Error(`${file} is not an E2E marker`);
  return parsed;
}

async function writeMarker(copied: string[]): Promise<void> {
  const marker: Marker = { schema: 1, checkout: CHECKOUT, copied };
  await writeFile(at(MARKER), `${JSON.stringify(marker, null, 2)}\n`, { mode: 0o600 });
}

async function linkedFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isSymbolicLink())
    .map((entry) => path.join(entry.parentPath, entry.name));
}

async function replaceLinksWithCopies(): Promise<string[]> {
  const copied: string[] = [];
  for (const link of await linkedFiles(agentDir)) {
    const target = await realpath(link);
    if (!target.startsWith(`${CHECKOUT}${path.sep}`)) continue;
    if (!(await lstat(target)).isFile()) throw new Error(`${link} links to a folder: ${target}`);
    await rm(link);
    await copyFile(target, link);
    copied.push(path.relative(agentDir, link));
  }
  return copied;
}

async function pinnedRoamVersion(): Promise<string> {
  const parsed: unknown = JSON.parse(await readFile(ROAM_MANIFEST, "utf8"));
  if (!hasVersion(parsed)) throw new Error(`${ROAM_MANIFEST} has no version`);
  return parsed.version;
}

async function installRoam(): Promise<void> {
  const version = await pinnedRoamVersion();
  await mkdir(at("app"), { recursive: true });
  await writeFile(at("app", "package.json"), '{ "private": true }\n');
  const flags = ["--ignore-scripts", "--no-audit", "--no-fund", "--save-exact"];
  await run("npm", ["install", ...flags, `@earendil-works/pi-roam@${version}`], at("app"));
}

async function create(): Promise<void> {
  if (await exists(root)) {
    const { copied } = await readMarker();
    for (const file of copied) await rm(path.join(agentDir, file), { force: true });
  }
  await mkdir(root, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700);
  await writeMarker([]);
  await mkdir(at("home"), { recursive: true });
  await mkdir(at("work"), { recursive: true });
  await run(LAUNCHER, ["self", "setup"]);
  await writeMarker(await replaceLinksWithCopies());
  await installRoam();
}

async function start(): Promise<void> {
  await readMarker();
  await run(roamCli, ["--dir", at("roam"), "--port", PORT, "start"]);
  await run(LAUNCHER, ["self", "roam", "install", "--dir", at("roam"), "--command", roamCli]);
}

async function stop(): Promise<void> {
  await readMarker();
  await run(roamCli, ["--dir", at("roam"), "stop"]);
}

async function remove(): Promise<void> {
  await readMarker();
  if (await exists(at("roam"))) await stop();
  await rm(root, { recursive: true });
  process.stdout.write(`deleted ${root}\n`);
}

async function choco(args: readonly string[]): Promise<void> {
  await readMarker();
  await run(LAUNCHER, args, at("work"));
}

const [action, ...rest] = process.argv.slice(2);
if (action === "create") await create();
else if (action === "start") await start();
else if (action === "stop") await stop();
else if (action === "delete") await remove();
else if (action === "choco-pi") await choco(rest);
else {
  process.stderr.write(
    "Usage: node tests/live/roam-e2e.ts create|start|stop|delete|choco-pi [args...]\n",
  );
  process.exitCode = 2;
}
