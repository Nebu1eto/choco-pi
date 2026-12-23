import { constants } from "node:fs";
import { access } from "node:fs/promises";
import path from "node:path";
import type { CodingLink } from "./coding-session.ts";
import type { RpcLaunch } from "./rpc-process.ts";

const FOREIGN_VARIABLES = /^(PI_ROAM_|PI_SESSION|PI_CODING_AGENT)/;

export function withOwnNode(searchPath: string): string {
  return [searchPath, path.dirname(process.execPath)].filter(Boolean).join(path.delimiter);
}

async function isExecutable(file: string): Promise<boolean> {
  try {
    await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function findLauncher(pluginFolder: string, searchPath: string): Promise<string> {
  const candidates = [
    path.resolve(pluginFolder, "..", "..", "bin"),
    ...searchPath.split(path.delimiter).filter(Boolean),
  ];
  for (const folder of candidates) {
    const file = path.join(folder, "choco-pi");
    if (await isExecutable(file)) return file;
  }
  throw new Error("choco-pi was not found next to the plugin or on the PATH of Pi Roam's server");
}

export async function codingLaunch(
  pluginFolder: string,
  { folder, sessionFile, trusted }: CodingLink,
  environment: NodeJS.ProcessEnv,
): Promise<RpcLaunch> {
  await access(folder).catch((cause: unknown) => {
    throw new Error(`the session's folder is gone: ${folder}`, { cause });
  });
  const command = await findLauncher(pluginFolder, environment.PATH ?? "");
  const own = Object.entries(environment).filter(([name]) => !FOREIGN_VARIABLES.test(name));
  const env = {
    ...Object.fromEntries(own),
    PATH: withOwnNode(environment.PATH ?? ""),
    CHOCO_PI_HOST: "roam",
  };
  const args = ["--mode", "rpc"];
  if (trusted) args.push("--approve");
  if (sessionFile !== null) args.push("--session", sessionFile);
  return { command, args, folder, env };
}
