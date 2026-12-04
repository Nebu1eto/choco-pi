import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { arr, compile, lit, nullable, obj, opt, str, type Static } from "@earendil-works/pi-schema";
import { piAgentDir } from "./pi-paths.ts";
import { PI_SDK_REQUIREMENT, isSupportedPiVersion } from "./pi-target.ts";

export const ProfileMarkerSchema = obj({
  schema: lit(1),
  name: lit("choco-pi"),
  checkout: str(),
  revision: nullable(str()),
  installedAt: str(),
  pi: obj({
    version: nullable(str()),
    launcher: nullable(str()),
  }),
  hostBridge: obj({
    schema: lit(1),
    entryPrefix: lit("choco-pi:host-bridge"),
    statusKey: lit("choco-pi.host-bridge"),
    reportStatusKey: opt(lit("choco-pi.report")),
  }),
  bundledPackages: opt(arr(str())),
});
export type ProfileMarker = Static<typeof ProfileMarkerSchema>;
const isProfileMarker = compile(ProfileMarkerSchema).check;
export type ProfileMarkerObservation =
  | {
      path: string;
      status: "valid";
      marker: ProfileMarker;
      observedPiVersion: string | null;
      warning?: string;
    }
  | {
      path: string;
      status: "missing" | "invalid" | "unreadable";
      reason: string;
    };

export function profileMarkerPath(agentDir = piAgentDir(process.env, homedir())): string {
  return path.resolve(agentDir, "choco-pi", "profile.json");
}

const runFile = promisify(execFile);
export async function checkoutRevision(checkout: string): Promise<string | null> {
  try {
    const { stdout } = await runFile("git", ["-C", checkout, "rev-parse", "--short", "HEAD"], {
      timeout: 5000,
      maxBuffer: 4096,
    });
    const revision = stdout.trim();
    return /^[a-f0-9]{7,64}$/.test(revision) ? revision : null;
  } catch {
    return null;
  }
}

export async function launcherVersion(launcher: string): Promise<string | null> {
  try {
    const { stdout } = await runFile(launcher, ["--version"], {
      timeout: 5000,
      maxBuffer: 4096,
    });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

export async function resolvePiLauncher(override?: string): Promise<ProfileMarker["pi"]> {
  const configured = process.env.CHOCO_PI_LAUNCHER;
  const selected = override ?? (configured === "" ? undefined : configured);
  if (selected !== undefined) {
    const launcher = path.resolve(selected);
    return { launcher, version: await launcherVersion(launcher) };
  }
  const candidates = new Set(
    (process.env.PATH ?? "")
      .split(path.delimiter)
      .map((directory) => path.resolve(directory, "pi")),
  );
  for (const launcher of candidates) {
    const version = await launcherVersion(launcher);
    if (version !== null && isSupportedPiVersion(version)) return { launcher, version };
  }
  return { launcher: null, version: null };
}

export async function writeProfileMarker(
  agentDir: string,
  checkout: string,
  pi: ProfileMarker["pi"],
  bundledPackages: readonly string[],
): Promise<string> {
  const target = profileMarkerPath(agentDir);
  const root = path.resolve(checkout);
  const marker: ProfileMarker = {
    schema: 1,
    name: "choco-pi",
    checkout: root,
    revision: await checkoutRevision(root),
    installedAt: new Date().toISOString(),
    pi,
    hostBridge: {
      schema: 1,
      entryPrefix: "choco-pi:host-bridge",
      statusKey: "choco-pi.host-bridge",
      reportStatusKey: "choco-pi.report",
    },
    bundledPackages: [...bundledPackages],
  };
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  await chmod(path.dirname(target), 0o700);
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(marker, null, 2)}\n`, {
      mode: 0o600,
      flag: "wx",
    });
    await chmod(temporary, 0o600);
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
  return target;
}

type MarkerStep<Value> =
  | { ok: true; value: Value }
  | { ok: false; observation: ProfileMarkerObservation };

function invalidMarker(target: string, reason: string): ProfileMarkerObservation {
  return { path: target, status: "invalid", reason };
}

async function readMarkerContents(target: string): Promise<MarkerStep<string>> {
  try {
    return { ok: true, value: await readFile(target, "utf8") };
  } catch (error) {
    const missing = error instanceof Error && "code" in error && error.code === "ENOENT";
    return {
      ok: false,
      observation: {
        path: target,
        status: missing ? "missing" : "unreadable",
        reason: missing ? "Profile marker is absent" : "Profile marker could not be read",
      },
    };
  }
}

function parseMarker(target: string, contents: string): MarkerStep<ProfileMarker> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    return { ok: false, observation: invalidMarker(target, "Profile marker is not valid JSON") };
  }
  if (
    !isProfileMarker(parsed) ||
    !path.isAbsolute(parsed.checkout) ||
    (parsed.pi.launcher !== null && !path.isAbsolute(parsed.pi.launcher)) ||
    !Number.isFinite(Date.parse(parsed.installedAt))
  ) {
    return {
      ok: false,
      observation: invalidMarker(target, "Profile marker does not match schema 1"),
    };
  }
  return { ok: true, value: parsed };
}

async function checkoutProblem(checkout: string): Promise<string | undefined> {
  try {
    if (!(await stat(checkout)).isDirectory()) return "Profile marker checkout is not a directory";
  } catch {
    return "Profile marker checkout is unavailable";
  }
  return undefined;
}

function launcherWarning(
  launcher: string | null,
  observedPiVersion: string | null,
): string | undefined {
  if (launcher === null)
    return `No compatible Pi launcher recorded (requires ${PI_SDK_REQUIREMENT})`;
  if (observedPiVersion !== null && isSupportedPiVersion(observedPiVersion)) return undefined;
  return `Recorded Pi launcher reports ${observedPiVersion ?? "unavailable"}; requires ${PI_SDK_REQUIREMENT}`;
}

export async function readProfileMarker(agentDir?: string): Promise<ProfileMarkerObservation> {
  const target = profileMarkerPath(agentDir);
  const contents = await readMarkerContents(target);
  if (!contents.ok) return contents.observation;
  const parsed = parseMarker(target, contents.value);
  if (!parsed.ok) return parsed.observation;
  const marker = parsed.value;
  const checkoutReason = await checkoutProblem(marker.checkout);
  if (checkoutReason !== undefined) return invalidMarker(target, checkoutReason);
  const observedPiVersion =
    marker.pi.launcher === null ? null : await launcherVersion(marker.pi.launcher);
  const warning = launcherWarning(marker.pi.launcher, observedPiVersion);
  const observation: ProfileMarkerObservation = {
    path: target,
    status: "valid",
    marker,
    observedPiVersion,
  };
  if (warning) observation.warning = warning;
  return observation;
}
