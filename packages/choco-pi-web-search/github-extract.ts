import { nonEmptyString } from "./value-guards.ts";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  basename,
  dirname,
  extname,
  join,
  resolve as resolvePath,
  sep as pathSep,
} from "node:path";
import { activityMonitor } from "./activity.ts";
import type { ExtractedContent } from "./extract.ts";
import { checkGhAvailable, checkRepoSize, fetchViaApi, showGhHint } from "./github-api.ts";
const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".bmp",
  ".ico",
  ".webp",
  ".svg",
  ".tiff",
  ".tif",
  ".mp3",
  ".mp4",
  ".avi",
  ".mov",
  ".mkv",
  ".flv",
  ".wmv",
  ".wav",
  ".ogg",
  ".webm",
  ".flac",
  ".aac",
  ".zip",
  ".tar",
  ".gz",
  ".bz2",
  ".xz",
  ".7z",
  ".rar",
  ".zst",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".bin",
  ".o",
  ".a",
  ".lib",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
  ".pdf",
  ".doc",
  ".docx",
  ".xls",
  ".xlsx",
  ".ppt",
  ".pptx",
  ".sqlite",
  ".db",
  ".sqlite3",
  ".pyc",
  ".pyo",
  ".class",
  ".jar",
  ".war",
  ".iso",
  ".img",
  ".dmg",
]);

const NOISE_DIRS = new Set([
  "node_modules",
  "vendor",
  ".next",
  "dist",
  "build",
  "__pycache__",
  ".venv",
  "venv",
  ".tox",
  ".mypy_cache",
  ".pytest_cache",
  "target",
  ".gradle",
  ".idea",
  ".vscode",
]);

const MAX_INLINE_FILE_CHARS = 100_000;
const MAX_TREE_ENTRIES = 200;

function hasAsciiControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export interface GitHubUrlInfo {
  owner: string;
  repo: string;
  ref?: string;
  refIsFullSha: boolean;
  path?: string;
  type: "root" | "blob" | "tree";
}

interface CachedClone {
  destination: CloneDestination;
  clonePromise: Promise<string | null>;
}

interface CloneDestination {
  rootPath: string;
  localPath: string;
}

interface GitHubCloneConfig {
  enabled: boolean;
  maxRepoSizeMB: number;
  cloneTimeoutSeconds: number;
  clonePath: string;
}

const cloneCache = new Map<string, CachedClone>();

let cachedConfig: GitHubCloneConfig | null = null;

function isNumber(value: ConfigValue | undefined): value is number {
  return Object.prototype.toString.call(value) === "[object Number]";
}

function isString(value: ConfigValue | undefined): value is string {
  return Object.prototype.toString.call(value) === "[object String]";
}

function normalizeEnabled(value: ConfigValue | undefined, fallback: boolean): boolean {
  return value === true || value === false ? value : fallback;
}

function normalizePositiveNumber(value: ConfigValue | undefined, fallback: number): number {
  if (!isNumber(value) || !Number.isFinite(value)) return fallback;
  return value > 0 ? value : fallback;
}

function expandPath(value: string): string {
  let expanded = value;
  if (expanded.startsWith("~/") || expanded === "~") {
    expanded = expanded.replace(
      /^~/,
      nonEmptyString(process.env.HOME) ?? nonEmptyString(process.env.USERPROFILE) ?? "",
    );
  }
  expanded = expanded.replace(/\$([A-Z_][A-Z0-9_]*)/gi, (match: string, varName: string) => {
    return process.env[varName] ?? match;
  });
  return expanded;
}

function normalizeClonePath(value: ConfigValue | undefined, fallback: string): string {
  if (!isString(value)) return fallback;
  const normalized = value.trim();
  if (normalized.length === 0) return fallback;
  return expandPath(normalized);
}

function loadGitHubConfig(): GitHubCloneConfig {
  if (cachedConfig) return cachedConfig;

  const defaults: GitHubCloneConfig = {
    enabled: true,
    maxRepoSizeMB: 350,
    cloneTimeoutSeconds: 30,
    clonePath: "/tmp/pi-github-repos",
  };

  const raw = getCachedWebSearchConfig();

  const gc = isConfigObject(raw.githubClone) ? raw.githubClone : {};
  cachedConfig = {
    enabled: normalizeEnabled(gc.enabled, defaults.enabled),
    maxRepoSizeMB: normalizePositiveNumber(gc.maxRepoSizeMB, defaults.maxRepoSizeMB),
    cloneTimeoutSeconds: normalizePositiveNumber(
      gc.cloneTimeoutSeconds,
      defaults.cloneTimeoutSeconds,
    ),
    clonePath: normalizeClonePath(gc.clonePath, defaults.clonePath),
  };
  return cachedConfig;
}

const NON_CODE_SEGMENTS = new Set([
  "issues",
  "pull",
  "pulls",
  "discussions",
  "releases",
  "wiki",
  "actions",
  "settings",
  "security",
  "projects",
  "graphs",
  "compare",
  "commits",
  "tags",
  "branches",
  "stargazers",
  "watchers",
  "network",
  "forks",
  "milestone",
  "labels",
  "packages",
  "codespaces",
  "contribute",
  "community",
  "sponsors",
  "invitations",
  "notifications",
  "insights",
]);

const GITHUB_OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const GITHUB_REPO_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;

function decodedPathSegments(pathname: string): string[] | null {
  const segments: string[] = [];
  for (const segment of pathname.split("/").filter(Boolean)) {
    try {
      segments.push(decodeURIComponent(segment));
    } catch {
      return null;
    }
  }
  return segments;
}

function isValidOwner(owner: string): boolean {
  return GITHUB_OWNER_PATTERN.test(owner) && !owner.includes("--");
}

function isValidRepo(repo: string): boolean {
  return GITHUB_REPO_PATTERN.test(repo) && repo !== "." && repo !== "..";
}

function isValidRef(ref: string): boolean {
  return ref.length > 0 && ref.length <= 1024 && !hasAsciiControlCharacter(ref);
}

function githubHostPath(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  return host === "github.com" || host === "www.github.com" ? parsed.pathname : null;
}

function parseRefLocation(owner: string, repo: string, segments: string[]): GitHubUrlInfo | null {
  const action = segments[2];
  if (action !== "blob" && action !== "tree") return null;
  if (segments.length < 4) return null;
  const ref = segments[3];
  if (!isValidRef(ref)) return null;
  return {
    owner,
    repo,
    ref,
    refIsFullSha: /^[0-9a-f]{40}$/.test(ref),
    path: segments.slice(4).join("/"),
    type: action,
  };
}

export function parseGitHubUrl(url: string): GitHubUrlInfo | null {
  const pathname = githubHostPath(url);
  if (pathname === null) return null;
  const segments = decodedPathSegments(pathname);
  if (!segments || segments.length < 2) return null;

  const owner = segments[0];
  const repo = segments[1].replace(/\.git$/, "");
  if (!isValidOwner(owner) || !isValidRepo(repo)) return null;
  if (NON_CODE_SEGMENTS.has(segments[2]?.toLowerCase())) return null;
  if (segments.length === 2) return { owner, repo, refIsFullSha: false, type: "root" };
  return parseRefLocation(owner, repo, segments);
}

function cacheKey(owner: string, repo: string, ref?: string): string {
  return ref ? `${owner}/${repo}@${ref}` : `${owner}/${repo}`;
}

function cloneDestination(
  config: GitHubCloneConfig,
  owner: string,
  repo: string,
  ref?: string,
): CloneDestination | null {
  try {
    mkdirSync(resolvePath(config.clonePath), { recursive: true });
    const rootPath = realpathSync(resolvePath(config.clonePath));
    const digest = createHash("sha256")
      .update(JSON.stringify([owner, repo, ref ?? null]))
      .digest("hex");
    const localPath = resolvePath(rootPath, digest);
    if (dirname(localPath) !== rootPath) return null;
    return { rootPath, localPath };
  } catch {
    return null;
  }
}

function removeCloneDestination(destination: CloneDestination): boolean {
  const rootPath = resolvePath(destination.rootPath);
  const localPath = resolvePath(destination.localPath);
  if (dirname(localPath) !== rootPath || !/^[0-9a-f]{64}$/.test(basename(localPath))) return false;
  try {
    const entry = lstatSync(localPath);
    if (entry.isSymbolicLink()) unlinkSync(localPath);
    else rmSync(localPath, { recursive: true, force: true });
    return true;
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") return true;
    return false;
  }
}

const PROCESS_KILL_GRACE_MS = 3000;

function terminateProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;

  if (process.platform === "win32") {
    const killer = execFile(
      "taskkill",
      ["/pid", String(pid), "/T", "/F"],
      { windowsHide: true },
      (err) => {
        if (err) child.kill();
      },
    );
    killer.unref();
    return;
  }

  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    child.kill();
  }

  const forceKill = setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }, PROCESS_KILL_GRACE_MS);
  forceKill.unref();
}

function execClone(
  args: string[],
  destination: CloneDestination,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string | null> {
  return new Promise((resolve) => {
    const { localPath } = destination;
    let settled = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;

    const finish = (success: boolean) => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);

      if (!success) {
        removeCloneDestination(destination);
        resolve(null);
        return;
      }
      resolve(localPath);
    };

    const child = spawn(args[0], args.slice(1), {
      detached: process.platform !== "win32",
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GCM_INTERACTIVE: "Never",
        GH_PROMPT_DISABLED: "1",
      },
      stdio: "ignore",
      windowsHide: true,
    });

    child.once("error", () => {
      finish(false);
    });
    child.once("close", (code) => {
      finish(code === 0);
    });

    timeout = setTimeout(() => {
      terminateProcessTree(child);
    }, timeoutMs);
    timeout.unref();

    if (signal) {
      onAbort = () => {
        if (timeout) clearTimeout(timeout);
        terminateProcessTree(child);
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

async function cloneRepo(
  owner: string,
  repo: string,
  ref: string | undefined,
  config: GitHubCloneConfig,
  destination: CloneDestination,
  signal?: AbortSignal,
): Promise<string | null> {
  const { localPath } = destination;
  if (!removeCloneDestination(destination)) return null;

  const timeoutMs = config.cloneTimeoutSeconds * 1000;
  const hasGh = await checkGhAvailable();

  if (hasGh) {
    const args = [
      "gh",
      "repo",
      "clone",
      `${owner}/${repo}`,
      localPath,
      "--",
      "--depth",
      "1",
      "--single-branch",
    ];
    if (ref) args.push("--branch", ref);
    return execClone(args, destination, timeoutMs, signal);
  }

  showGhHint();

  const gitUrl = `https://github.com/${owner}/${repo}.git`;
  const args = ["git", "clone", "--depth", "1", "--single-branch"];
  if (ref) args.push("--branch", ref);
  args.push(gitUrl, localPath);
  return execClone(args, destination, timeoutMs, signal);
}

function isBinaryFile(filePath: string): boolean {
  const ext = extname(filePath).toLowerCase();
  if (BINARY_EXTENSIONS.has(ext)) return true;

  let fd: number;
  try {
    fd = openSync(filePath, "r");
  } catch {
    return false;
  }
  try {
    const buf = Buffer.alloc(512);
    const bytesRead = readSync(fd, buf, 0, 512, 0);
    for (let i = 0; i < bytesRead; i++) {
      if (buf[i] === 0) return true;
    }
  } catch {
    return false;
  } finally {
    closeSync(fd);
  }

  return false;
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function resolveWithinRepo(rootPath: string, relativePath: string): string | null {
  const normalizedRoot = resolvePath(rootPath);
  const candidate = resolvePath(normalizedRoot, relativePath);
  if (candidate !== normalizedRoot) {
    const rootPrefix = normalizedRoot.endsWith(pathSep) ? normalizedRoot : normalizedRoot + pathSep;
    if (!candidate.startsWith(rootPrefix)) return null;
  }

  if (!existsSync(candidate)) return candidate;

  try {
    const realRoot = realpathSync(normalizedRoot);
    const realCandidate = realpathSync(candidate);
    if (realCandidate === realRoot) return candidate;
    const realRootPrefix = realRoot.endsWith(pathSep) ? realRoot : realRoot + pathSep;
    return realCandidate.startsWith(realRootPrefix) ? candidate : null;
  } catch {
    return null;
  }
}

function readTextFile(path: string): string | null {
  try {
    return readFileSync(path, "utf-8");
  } catch {
    return null;
  }
}

function buildTree(rootPath: string): string {
  const entries: string[] = [];

  function walk(dir: string, relPath: string): void {
    if (entries.length >= MAX_TREE_ENTRIES) return;

    let items: string[];
    try {
      items = readdirSync(dir).sort();
    } catch {
      return;
    }

    for (const item of items) {
      if (entries.length >= MAX_TREE_ENTRIES) return;
      if (item === ".git") continue;

      const rel = relPath ? `${relPath}/${item}` : item;
      const safePath = resolveWithinRepo(rootPath, rel);
      if (!safePath) {
        entries.push(`${rel}  [outside repo skipped]`);
        continue;
      }

      let stat;
      try {
        stat = statSync(safePath);
      } catch {
        continue;
      }

      if (stat.isDirectory()) {
        if (NOISE_DIRS.has(item)) {
          entries.push(`${rel}/  [skipped]`);
          continue;
        }
        entries.push(`${rel}/`);
        walk(safePath, rel);
      } else {
        entries.push(rel);
      }
    }
  }

  walk(rootPath, "");

  if (entries.length >= MAX_TREE_ENTRIES) {
    entries.push(`... (truncated at ${MAX_TREE_ENTRIES} entries)`);
  }

  return entries.join("\n");
}

function buildDirListing(rootPath: string, subPath: string): string {
  const targetPath = resolveWithinRepo(rootPath, subPath);
  if (!targetPath) return "(path escapes repository root)";
  const lines: string[] = [];

  let items: string[];
  try {
    items = readdirSync(targetPath).sort();
  } catch {
    return "(directory not readable)";
  }

  for (const item of items) {
    if (item === ".git") continue;
    const rel = subPath ? `${subPath}/${item}` : item;
    const safePath = resolveWithinRepo(rootPath, rel);
    if (!safePath) {
      lines.push(`  ${item}  (outside repo)`);
      continue;
    }
    try {
      const stat = statSync(safePath);
      if (stat.isDirectory()) {
        lines.push(`  ${item}/`);
      } else {
        lines.push(`  ${item}  (${formatFileSize(stat.size)})`);
      }
    } catch {
      lines.push(`  ${item}  (unreadable)`);
    }
  }

  return lines.join("\n");
}

function readReadme(localPath: string): string | null {
  const candidates = ["README.md", "readme.md", "README", "README.txt", "README.rst"];
  for (const name of candidates) {
    const readmePath = join(localPath, name);
    if (existsSync(readmePath)) {
      try {
        const content = readFileSync(readmePath, "utf-8");
        return content.length > 8192
          ? content.slice(0, 8192) + "\n\n[README truncated at 8K chars]"
          : content;
      } catch {
        continue;
      }
    }
  }
  return null;
}

const EXPLORE_HINT = "Use `read` and `bash` tools at the path above to explore further.";

function missingPathLines(localPath: string, path: string): string[] {
  return [
    `Path \`${path}\` not found in clone. Showing repository root instead.`,
    "",
    "## Structure",
    buildTree(localPath),
  ];
}

function rootContentLines(localPath: string): string[] {
  const tree = buildTree(localPath);
  const readme = readReadme(localPath);
  const readmeLines = readme ? ["## README.md", readme, ""] : [];
  return ["## Structure", tree, "", ...readmeLines, EXPLORE_HINT];
}

function treeContentLines(localPath: string, dirPath: string): string[] {
  const fullDirPath = resolveWithinRepo(localPath, dirPath);
  const listing =
    !fullDirPath || !existsSync(fullDirPath)
      ? missingPathLines(localPath, dirPath)
      : [`## ${dirPath || "/"}`, buildDirListing(localPath, dirPath)];
  return [...listing, "", EXPLORE_HINT];
}

function fileTextLines(fullFilePath: string, filePath: string): string[] {
  const content = readTextFile(fullFilePath);
  if (content === null) {
    return [`Could not read \`${filePath}\` as UTF-8 text.`, "", EXPLORE_HINT];
  }
  const body =
    content.length > MAX_INLINE_FILE_CHARS
      ? [
          content.slice(0, MAX_INLINE_FILE_CHARS),
          "",
          `[File truncated at 100K chars. Full file: ${fullFilePath}]`,
        ]
      : [content];
  return [`## ${filePath}`, ...body, "", EXPLORE_HINT];
}

function blobContentLines(localPath: string, filePath: string): string[] {
  const fullFilePath = resolveWithinRepo(localPath, filePath);
  if (!fullFilePath || !existsSync(fullFilePath)) {
    return [...missingPathLines(localPath, filePath), "", EXPLORE_HINT];
  }
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(fullFilePath);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    return [`Could not inspect \`${filePath}\`: ${message}`, "", EXPLORE_HINT];
  }
  if (stat.isDirectory()) {
    return [`## ${filePath || "/"}`, buildDirListing(localPath, filePath), "", EXPLORE_HINT];
  }
  if (isBinaryFile(fullFilePath)) {
    const ext = extname(filePath).replace(".", "");
    return [
      `## ${filePath}`,
      `Binary file (${ext}, ${formatFileSize(stat.size)}). Use \`read\` or \`bash\` tools at the path above to inspect.`,
    ];
  }
  return fileTextLines(fullFilePath, filePath);
}

function contentLinesFor(localPath: string, info: GitHubUrlInfo): string[] {
  if (info.type === "root") return rootContentLines(localPath);
  if (info.type === "tree") return treeContentLines(localPath, info.path ?? "");
  return blobContentLines(localPath, info.path ?? "");
}

function generateContent(localPath: string, info: GitHubUrlInfo): string {
  return [`Repository cloned to: ${localPath}`, "", ...contentLinesFor(localPath, info)].join("\n");
}

function clonedContent(url: string, localPath: string, info: GitHubUrlInfo): ExtractedContent {
  const title = info.path
    ? `${info.owner}/${info.repo} - ${info.path}`
    : `${info.owner}/${info.repo}`;
  return { url, title, content: generateContent(localPath, info), error: null };
}

async function awaitCachedClone(
  cached: CachedClone,
  url: string,
  info: GitHubUrlInfo,
  signal?: AbortSignal,
): Promise<ExtractedContent | null> {
  if (signal?.aborted) return null;
  const result = await cached.clonePromise;
  if (signal?.aborted) return null;
  if (result) return clonedContent(url, result, info);
  return fetchViaApi(url, info.owner, info.repo, info);
}

type RepoSizeGate = { proceed: true } | { proceed: false; result: ExtractedContent | null };

function abortedExtraction(activityId: string): null {
  activityMonitor.logComplete(activityId, 0);
  return null;
}

async function settleWithApiFallback(
  url: string,
  info: GitHubUrlInfo,
  activityId: string,
  failureReason: string,
  sizeNote?: string,
): Promise<ExtractedContent | null> {
  const apiView = await fetchViaApi(url, info.owner, info.repo, info, sizeNote);
  if (apiView) activityMonitor.logComplete(activityId, 200);
  else activityMonitor.logError(activityId, failureReason);
  return apiView;
}

async function repoSizeGate(
  url: string,
  info: GitHubUrlInfo,
  config: GitHubCloneConfig,
  activityId: string,
  signal: AbortSignal | undefined,
): Promise<RepoSizeGate> {
  const sizeKB = await checkRepoSize(info.owner, info.repo);
  if (signal?.aborted) return { proceed: false, result: abortedExtraction(activityId) };
  if (sizeKB === null) return { proceed: true };
  const sizeMB = sizeKB / 1024;
  if (sizeMB <= config.maxRepoSizeMB) return { proceed: true };
  const sizeNote =
    `Note: Repository is ${Math.round(sizeMB)}MB (threshold: ${config.maxRepoSizeMB}MB). ` +
    `Showing API-fetched content instead of full clone. Ask the user if they'd like to clone the full repo -- ` +
    `if yes, call fetch_content again with the same URL and add force_clone: true to the params.`;
  const result = await settleWithApiFallback(
    url,
    info,
    activityId,
    "api fallback unavailable for oversized repository",
    sizeNote,
  );
  return { proceed: false, result };
}

async function awaitCachedCloneWithActivity(
  cached: CachedClone,
  url: string,
  info: GitHubUrlInfo,
  activityId: string,
  signal: AbortSignal | undefined,
): Promise<ExtractedContent | null> {
  const cachedResult = await awaitCachedClone(cached, url, info, signal);
  if (signal?.aborted) activityMonitor.logComplete(activityId, 0);
  else if (cachedResult) activityMonitor.logComplete(activityId, 200);
  else activityMonitor.logError(activityId, "clone failed");
  return cachedResult;
}

async function cloneAndRender(
  url: string,
  info: GitHubUrlInfo,
  config: GitHubCloneConfig,
  activityId: string,
  signal: AbortSignal | undefined,
): Promise<ExtractedContent | null> {
  const destination = cloneDestination(config, info.owner, info.repo, info.ref);
  if (!destination) {
    return settleWithApiFallback(url, info, activityId, "invalid clone destination");
  }
  const key = cacheKey(info.owner, info.repo, info.ref);
  const clonePromise = cloneRepo(info.owner, info.repo, info.ref, config, destination, signal);
  cloneCache.set(key, { destination, clonePromise });

  const result = await clonePromise;
  if (signal?.aborted) {
    if (!result) cloneCache.delete(key);
    return abortedExtraction(activityId);
  }
  if (!result) {
    cloneCache.delete(key);
    return settleWithApiFallback(url, info, activityId, "clone and API fallback failed");
  }
  activityMonitor.logComplete(activityId, 200);
  return clonedContent(url, result, info);
}

async function extractClonedRepository(
  url: string,
  info: GitHubUrlInfo,
  config: GitHubCloneConfig,
  forceClone: boolean | undefined,
  signal: AbortSignal | undefined,
): Promise<ExtractedContent | null> {
  const activityId = activityMonitor.logStart({
    type: "fetch",
    url: `github.com/${info.owner}/${info.repo}`,
  });
  if (!forceClone) {
    const gate = await repoSizeGate(url, info, config, activityId, signal);
    if (!gate.proceed) return gate.result;
  }
  if (signal?.aborted) return abortedExtraction(activityId);
  const cachedAfterSizeCheck = cloneCache.get(cacheKey(info.owner, info.repo, info.ref));
  if (cachedAfterSizeCheck) {
    return awaitCachedCloneWithActivity(cachedAfterSizeCheck, url, info, activityId, signal);
  }
  return cloneAndRender(url, info, config, activityId, signal);
}

export async function extractGitHub(
  url: string,
  signal?: AbortSignal,
  forceClone?: boolean,
): Promise<ExtractedContent | null> {
  const info = parseGitHubUrl(url);
  if (!info || signal?.aborted) return null;

  const config = loadGitHubConfig();
  if (!config.enabled) return null;

  const cached = cloneCache.get(cacheKey(info.owner, info.repo, info.ref));
  if (cached) return awaitCachedClone(cached, url, info, signal);

  if (info.refIsFullSha) {
    const sizeNote = `Note: Commit SHA URLs use the GitHub API instead of cloning.`;
    return fetchViaApi(url, info.owner, info.repo, info, sizeNote);
  }
  return extractClonedRepository(url, info, config, forceClone, signal);
}

export function clearCloneCache(): void {
  for (const entry of cloneCache.values()) {
    removeCloneDestination(entry.destination);
  }
  cloneCache.clear();
  cachedConfig = null;
}
import { getCachedWebSearchConfig, isConfigObject, type ConfigValue } from "./config-loader.ts";
