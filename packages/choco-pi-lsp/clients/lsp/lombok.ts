import { readFile, readdir, stat } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { FS_FAN_OUT_LIMIT, mapBounded } from "../bounded-map.ts";

const LOMBOK_ENV_KEYS = ["CHOCO_PI_LSP_LOMBOK_JAR", "LOMBOK_JAR"] as const;
const LOMBOK_PROJECT_FILES = [
  "lombok.config",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  path.join("gradle", "libs.versions.toml"),
] as const;

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function readTextIfSmall(filePath: string, maxBytes = 512 * 1024): Promise<string> {
  try {
    const fileStat = await stat(filePath);
    if (!fileStat.isFile() || fileStat.size > maxBytes) return "";
    return await readFile(filePath, "utf-8");
  } catch {
    return "";
  }
}

function containsLombokDependency(text: string): boolean {
  return (
    /\borg\.projectlombok\b/i.test(text) ||
    /<artifactId>\s*lombok\s*<\/artifactId>/i.test(text) ||
    /\b(annotationProcessor|compileOnly|testCompileOnly|testAnnotationProcessor)\b[^\n]*\blombok\b/i.test(
      text,
    )
  );
}

export async function hasLombokProject(root: string): Promise<boolean> {
  const lombokConfig = path.join(root, "lombok.config");
  if (await isRegularFile(lombokConfig)) return true;

  for (const name of LOMBOK_PROJECT_FILES) {
    if (name === "lombok.config") continue;
    const text = await readTextIfSmall(path.join(root, name));
    if (text && containsLombokDependency(text)) return true;
  }
  return false;
}

async function envJarCandidate(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  for (const key of LOMBOK_ENV_KEYS) {
    const value = env[key]?.trim();
    if (value && (await isRegularFile(value))) return path.resolve(value);
  }
  return undefined;
}

function localJarCandidates(root: string): string[] {
  return [
    path.join(root, "lombok.jar"),
    path.join(root, ".lombok", "lombok.jar"),
    path.join(root, "lib", "lombok.jar"),
    path.join(root, "libs", "lombok.jar"),
  ];
}

async function regularFileMtime(filePath: string): Promise<number | undefined> {
  try {
    const fileStat = await stat(filePath);
    return fileStat.isFile() ? fileStat.mtimeMs : undefined;
  } catch {
    return undefined;
  }
}

async function newestExistingJar(candidates: string[]): Promise<string | undefined> {
  const mtimes = await mapBounded(candidates, FS_FAN_OUT_LIMIT, regularFileMtime);
  let best: { filePath: string; mtimeMs: number } | undefined;
  for (const [index, mtimeMs] of mtimes.entries()) {
    if (mtimeMs === undefined) continue;
    if (!best || mtimeMs > best.mtimeMs) {
      best = { filePath: candidates[index], mtimeMs };
    }
  }
  return best?.filePath;
}

async function mavenLocalLombokJar(home = os.homedir()): Promise<string | undefined> {
  const base = path.join(home, ".m2", "repository", "org", "projectlombok", "lombok");
  let versions: string[] = [];
  try {
    versions = await readdir(base);
  } catch {
    return undefined;
  }
  return newestExistingJar(
    versions.map((version) => path.join(base, version, `lombok-${version}.jar`)),
  );
}

async function gradleVersionJarCandidates(base: string, version: string): Promise<string[]> {
  const versionDir = path.join(base, version);
  let hashes: string[] = [];
  try {
    hashes = await readdir(versionDir);
  } catch {
    return [];
  }
  return hashes.map((hash) => path.join(versionDir, hash, `lombok-${version}.jar`));
}

async function gradleCacheLombokJar(home = os.homedir()): Promise<string | undefined> {
  const base = path.join(
    home,
    ".gradle",
    "caches",
    "modules-2",
    "files-2.1",
    "org.projectlombok",
    "lombok",
  );
  let versions: string[] = [];
  try {
    versions = await readdir(base);
  } catch {
    return undefined;
  }
  const perVersion = await mapBounded(versions, FS_FAN_OUT_LIMIT, (version) =>
    gradleVersionJarCandidates(base, version),
  );
  return newestExistingJar(perVersion.flat());
}

export async function resolveLombokJar(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  const explicit = await envJarCandidate(env);
  if (explicit) return explicit;
  return (
    (await newestExistingJar(localJarCandidates(root))) ??
    (await mavenLocalLombokJar()) ??
    (await gradleCacheLombokJar())
  );
}

export function hasLombokJavaAgent(jvmArgs: string | undefined): boolean {
  return /(^|\s)-javaagent:(?:"[^"]*lombok[^"]*\.jar"|\S*lombok\S*\.jar)/i.test(jvmArgs ?? "");
}

function appendJvmArg(existing: string | undefined, next: string): string {
  const trimmed = existing?.trim();
  return trimmed ? `${trimmed} ${next}` : next;
}

async function resolveLombokJavaAgentArg(
  root: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  if (baseEnv.CHOCO_PI_LSP_JAVA_LOMBOK === "0") return undefined;
  if (hasLombokJavaAgent(baseEnv.JDTLS_JVM_ARGS)) return undefined;

  const explicitJar = await envJarCandidate(baseEnv);
  if (!explicitJar && !(await hasLombokProject(root))) return undefined;

  const jar = explicitJar ?? (await resolveLombokJar(root, baseEnv));
  return jar ? `-javaagent:${jar}` : undefined;
}

export async function createLombokJdtlsArgs(
  root: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Promise<string[]> {
  const javaAgent = await resolveLombokJavaAgentArg(root, baseEnv);
  return javaAgent ? [`--jvm-arg=${javaAgent}`] : [];
}

export async function createLombokJdtlsEnv(
  root: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Promise<NodeJS.ProcessEnv | undefined> {
  const javaAgent = await resolveLombokJavaAgentArg(root, baseEnv);
  if (!javaAgent) return undefined;
  return {
    ...baseEnv,
    JDTLS_JVM_ARGS: appendJvmArg(baseEnv.JDTLS_JVM_ARGS, javaAgent),
  };
}
