import { createHash } from "node:crypto";
import { createReadStream, type Stats } from "node:fs";
import { lstat, open, readdir, readFile, readlink } from "node:fs/promises";
import path from "node:path";

const GITLINK_MODE = "160000";
const SYMLINK_MODE = "120000";

type TreeEntry = { mode: string; oid: string };

export type TreeEntries = ReadonlyMap<string, TreeEntry>;

export type RestorePlan = {
  deletions: string[];
  writes: string[];
  keptRepositories: string[];
  keptFiles: string[];
  occupyingRepositories: string[];
  uncapturedPaths: string[];
};

type RestorePlanOptions = {
  root: string;
  current: TreeEntries;
  target: TreeEntries;
  keep: ReadonlySet<string>;
  leftOut: ReadonlySet<string>;
  interrupted: boolean;
  hashFiles: (relativePaths: readonly string[]) => Promise<string[]>;
  filteredPaths: (relativePaths: readonly string[]) => Promise<ReadonlySet<string>>;
  checkoutBytes: (relativePath: string, oid: string) => Promise<Buffer | undefined>;
  checkoutTextDigest: (relativePath: string, oid: string) => Promise<string | undefined>;
};

type DirectoryState =
  | { kind: "directory" | "missing" | "replaceable" }
  | { kind: "repository" | "uncaptured"; path: string };

type FileComparison =
  | { kind: "captured"; relativePath: string }
  | { kind: "uncaptured"; relativePath: string; oid: string }
  | { kind: "nested"; relativePath: string; oid: string; repository: string };

export function parseTreeEntries(listing: string): TreeEntries {
  const entries = new Map<string, TreeEntry>();
  for (const record of listing.split("\0")) {
    const separator = record.indexOf("\t");
    if (separator === -1) continue;
    const [mode, , oid] = record.slice(0, separator).split(" ");
    if (mode && oid) entries.set(record.slice(separator + 1), { mode, oid });
  }
  return entries;
}

export function isSameEntry(left: TreeEntry | undefined, right: TreeEntry | undefined): boolean {
  return left?.mode === right?.mode && left?.oid === right?.oid;
}

function isMissing(error: Error): boolean {
  return "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

async function statIfPresent(file: string): Promise<Stats | undefined> {
  try {
    return await lstat(file);
  } catch (error) {
    if (error instanceof Error && isMissing(error)) return undefined;
    throw error;
  }
}

function foldedPath(relativePath: string): string {
  return relativePath.normalize("NFC").toLowerCase();
}

function foldedPaths(entries: TreeEntries): Map<string, string[]> {
  const folded = new Map<string, string[]>();
  for (const [relativePath, entry] of entries) {
    if (entry.mode === GITLINK_MODE) continue;
    const key = foldedPath(relativePath);
    const spellings = folded.get(key);
    if (spellings) spellings.push(relativePath);
    else folded.set(key, [relativePath]);
  }
  return folded;
}

function blobHash(size: number, oidLength: number) {
  return createHash(oidLength === 64 ? "sha256" : "sha1").update(`blob ${size}\0`);
}

async function linkOid(file: string, oidLength: number): Promise<string> {
  const content = await readlink(file, { encoding: "buffer" });
  return blobHash(content.length, oidLength).update(content).digest("hex");
}

async function fileOid(file: string, oidLength: number): Promise<string> {
  const handle = await open(file);
  try {
    const { size } = await handle.stat();
    const hash = blobHash(size, oidLength);
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      hash.update(Buffer.isBuffer(chunk) ? chunk : String(chunk));
    }
    return hash.digest("hex");
  } finally {
    await handle.close();
  }
}

export async function textDigest(content: AsyncIterable<Buffer | string>): Promise<string> {
  const hash = createHash("sha256");
  let pending = "";
  for await (const chunk of content) {
    const text = pending + (Buffer.isBuffer(chunk) ? chunk.toString("latin1") : chunk);
    pending = text.endsWith("\r") ? "\r" : "";
    const complete = text.slice(0, text.length - pending.length);
    hash.update(complete.replaceAll("\r\n", "\n"), "latin1");
  }
  return hash.update(pending).digest("hex");
}

class RestorePlanner {
  private readonly options: RestorePlanOptions;
  private readonly directories = new Map<string, DirectoryState>();
  private readonly currentSpellings: Map<string, string[]>;
  private readonly targetSpellings: Map<string, string[]>;
  private readonly capturedOids = new Set<string>();
  private readonly nestedRepositories = new Set<string>();
  private readonly occupyingRepositories = new Set<string>();
  private readonly uncapturedPaths = new Set<string>();
  private readonly keptFiles: string[] = [];
  private readonly writes: string[] = [];
  private readonly comparisons: FileComparison[] = [];
  private filteredPaths: ReadonlySet<string> = new Set();

  constructor(options: RestorePlanOptions) {
    this.options = options;
    this.currentSpellings = foldedPaths(options.current);
    this.targetSpellings = foldedPaths(options.target);
    for (const entries of [options.current, options.target]) {
      for (const { oid } of entries.values()) this.capturedOids.add(oid);
    }
  }

  async plan(): Promise<RestorePlan> {
    for (const [relativePath, entry] of this.options.target) {
      const parent = await this.directoryState(path.posix.dirname(relativePath));
      if (parent.kind === "repository") {
        await this.inspectNestedTarget(parent.path, relativePath, entry);
        continue;
      }
      if (this.options.keep.has(relativePath)) continue;
      if (isSameEntry(this.options.current.get(relativePath), entry)) continue;
      await this.inspectTarget(relativePath, entry, parent);
    }
    const deletions = await this.deletions();
    await this.compareFiles();
    return {
      deletions,
      writes: this.writes,
      keptRepositories: await this.keptRepositories(),
      keptFiles: this.keptFiles,
      occupyingRepositories: [...this.occupyingRepositories],
      uncapturedPaths: [...this.uncapturedPaths],
    };
  }

  private stat(relativePath: string): Promise<Stats | undefined> {
    return statIfPresent(path.join(this.options.root, relativePath));
  }

  private async isCaptured(relativePath: string, stats: Stats): Promise<boolean> {
    const entry = this.options.current.get(relativePath);
    if (entry && entry.mode !== GITLINK_MODE) return true;
    const spellings = this.currentSpellings.get(foldedPath(relativePath)) ?? [];
    return this.isOnDiskAs(spellings, stats);
  }

  private async isOnDiskAs(spellings: readonly string[], stats: Stats): Promise<boolean> {
    for (const spelling of spellings) {
      const other = await this.stat(spelling);
      if (other && other.dev === stats.dev && other.ino === stats.ino) return true;
    }
    return false;
  }

  private async directoryState(relativePath: string): Promise<DirectoryState> {
    if (relativePath === ".") return { kind: "directory" };
    const known = this.directories.get(relativePath);
    if (known) return known;
    const parent = await this.directoryState(path.posix.dirname(relativePath));
    const state = parent.kind === "directory" ? await this.inspectDirectory(relativePath) : parent;
    this.directories.set(relativePath, state);
    return state;
  }

  private async inspectDirectory(relativePath: string): Promise<DirectoryState> {
    const stats = await this.stat(relativePath);
    if (!stats) return { kind: "missing" };
    if (!stats.isDirectory()) {
      return (await this.isCaptured(relativePath, stats))
        ? { kind: "replaceable" }
        : { kind: "uncaptured", path: relativePath };
    }
    return (await this.isRepository(relativePath))
      ? { kind: "repository", path: relativePath }
      : { kind: "directory" };
  }

  private async isRepository(directory: string): Promise<boolean> {
    return (await this.stat(`${directory}/.git`)) !== undefined;
  }

  private async inspectNestedTarget(
    repository: string,
    relativePath: string,
    entry: TreeEntry,
  ): Promise<void> {
    this.nestedRepositories.add(repository);
    if (this.options.keep.has(repository)) return;
    const captured = this.options.current.get(relativePath);
    if (isSameEntry(captured, entry)) return;
    if (
      (captured && captured.mode !== GITLINK_MODE) ||
      !(await this.mayMatchNestedFile(repository, relativePath, entry))
    ) {
      this.occupyingRepositories.add(repository);
    }
  }

  private async mayMatchNestedFile(
    repository: string,
    relativePath: string,
    entry: TreeEntry,
  ): Promise<boolean> {
    const stats = await this.stat(relativePath);
    if (!stats) return false;
    if (entry.mode === GITLINK_MODE) return stats.isDirectory();
    if (entry.mode === SYMLINK_MODE) {
      if (!stats.isSymbolicLink()) return false;
      const file = path.join(this.options.root, relativePath);
      return (await linkOid(file, entry.oid.length)) === entry.oid;
    }
    const mode = stats.mode & 0o100 ? "100755" : "100644";
    if (!stats.isFile() || mode !== entry.mode || relativePath.includes("\n")) return false;
    this.comparisons.push({ kind: "nested", relativePath, oid: entry.oid, repository });
    return true;
  }

  private async inspectTarget(
    relativePath: string,
    entry: TreeEntry,
    parent: DirectoryState,
  ): Promise<void> {
    if (parent.kind === "uncaptured") this.uncapturedPaths.add(parent.path);
    const stats = parent.kind === "directory" ? await this.stat(relativePath) : undefined;
    if (!stats) {
      if (!this.options.leftOut.has(relativePath)) this.writes.push(relativePath);
      return;
    }
    if (stats.isDirectory()) {
      if (entry.mode === GITLINK_MODE) return;
      await this.inspectReplacedDirectory(relativePath);
      this.writes.push(relativePath);
      return;
    }
    if (await this.isCaptured(relativePath, stats)) {
      await this.inspectCapturedFile(relativePath, stats, entry.oid.length);
      this.writes.push(relativePath);
      return;
    }
    if (stats.isFile() && entry.mode.startsWith("100")) {
      this.comparisons.push({ kind: "uncaptured", relativePath, oid: entry.oid });
      return;
    }
    const unchangedLink =
      stats.isSymbolicLink() &&
      entry.mode === SYMLINK_MODE &&
      (await linkOid(path.join(this.options.root, relativePath), entry.oid.length)) === entry.oid;
    if (unchangedLink) this.keptFiles.push(relativePath);
    else this.uncapturedPaths.add(relativePath);
  }

  private async inspectCapturedFile(
    relativePath: string,
    stats: Stats,
    oidLength: number,
  ): Promise<void> {
    if (stats.isFile()) {
      this.comparisons.push({ kind: "captured", relativePath });
      return;
    }
    const file = path.join(this.options.root, relativePath);
    const captured =
      stats.isSymbolicLink() && this.capturedOids.has(await linkOid(file, oidLength));
    if (!captured) this.uncapturedPaths.add(relativePath);
  }

  private async inspectReplacedDirectory(relativePath: string): Promise<void> {
    const entries = await readdir(path.join(this.options.root, relativePath));
    if (await this.isRepository(relativePath)) {
      this.occupyingRepositories.add(relativePath);
      return;
    }
    for (const name of entries) {
      const child = `${relativePath}/${name}`;
      const stats = await this.stat(child);
      if (!stats) continue;
      if (stats.isDirectory()) await this.inspectReplacedDirectory(child);
      else if (!(await this.isCaptured(child, stats))) this.uncapturedPaths.add(child);
    }
  }

  private async compareFiles(): Promise<void> {
    if (this.comparisons.length === 0) return;
    const oids = await this.options.hashFiles(
      this.comparisons.map((comparison) => comparison.relativePath),
    );
    this.filteredPaths = await this.pathsWithFilter();
    for (const [index, comparison] of this.comparisons.entries()) {
      const { relativePath } = comparison;
      const cleanOid = oids[index] ?? "";
      if (comparison.kind === "nested") {
        if (cleanOid !== comparison.oid) this.occupyingRepositories.add(comparison.repository);
      } else if (comparison.kind === "captured") {
        if (!(await this.holdsCapturedContent(relativePath, cleanOid))) {
          this.uncapturedPaths.add(relativePath);
        }
      } else if (await this.matchesCheckout(relativePath, comparison.oid, cleanOid)) {
        this.keptFiles.push(relativePath);
      } else this.uncapturedPaths.add(relativePath);
    }
  }

  private async pathsWithFilter(): Promise<ReadonlySet<string>> {
    const captured = this.comparisons.filter((comparison) => comparison.kind === "captured");
    if (this.options.interrupted || captured.length === 0) return new Set();
    return this.options.filteredPaths(captured.map((comparison) => comparison.relativePath));
  }

  private async holdsCapturedContent(relativePath: string, cleanOid: string): Promise<boolean> {
    const isClean = this.capturedOids.has(cleanOid);
    if (isClean && !this.filteredPaths.has(relativePath)) return true;
    const file = path.join(this.options.root, relativePath);
    if (this.capturedOids.has(await fileOid(file, cleanOid.length))) return true;
    if (isClean && (await this.matchesCheckoutText(relativePath, cleanOid))) return true;
    for (const entries of [this.options.current, this.options.target]) {
      const oid = entries.get(relativePath)?.oid;
      if (oid && (await this.holdsCheckout(relativePath, oid))) return true;
    }
    return false;
  }

  private async matchesCheckoutText(relativePath: string, oid: string): Promise<boolean> {
    const written = await this.options.checkoutTextDigest(relativePath, oid);
    if (written === undefined) return false;
    const content = createReadStream(path.join(this.options.root, relativePath));
    return (await textDigest(content)) === written;
  }

  private async matchesCheckout(
    relativePath: string,
    oid: string,
    cleanOid: string,
  ): Promise<boolean> {
    if ((await fileOid(path.join(this.options.root, relativePath), oid.length)) === oid) {
      return true;
    }
    if (cleanOid !== oid) return false;
    return this.options.interrupted || this.holdsCheckout(relativePath, oid);
  }

  private async holdsCheckout(relativePath: string, oid: string): Promise<boolean> {
    const written = await this.options.checkoutBytes(relativePath, oid);
    if (!written) return false;
    const file = path.join(this.options.root, relativePath);
    const { size } = await lstat(file);
    if (this.options.interrupted ? size > written.length : size !== written.length) return false;
    return written.subarray(0, size).equals(await readFile(file));
  }

  private async isInsideTargetRepository(
    repository: string,
    relativePath: string,
  ): Promise<boolean> {
    let directory = relativePath;
    while (directory !== repository) {
      directory = path.posix.dirname(directory);
      const recorded = this.options.target.get(directory)?.mode === GITLINK_MODE;
      if (recorded && (await this.isRepository(directory))) return true;
    }
    return false;
  }

  private async inspectNestedDeletion(
    repository: string,
    relativePath: string,
    entry: TreeEntry,
  ): Promise<void> {
    this.nestedRepositories.add(repository);
    const { target, keep } = this.options;
    if (entry.mode === GITLINK_MODE || target.has(relativePath) || keep.has(repository)) return;
    if (await this.isInsideTargetRepository(repository, relativePath)) return;
    if (await this.stat(relativePath)) this.occupyingRepositories.add(repository);
  }

  private async deletions(): Promise<string[]> {
    const { current, target, keep } = this.options;
    const deletions: string[] = [];
    for (const [relativePath, entry] of current) {
      const parent = await this.directoryState(path.posix.dirname(relativePath));
      if (parent.kind === "repository") {
        await this.inspectNestedDeletion(parent.path, relativePath, entry);
        continue;
      }
      if (entry.mode === GITLINK_MODE || target.has(relativePath) || keep.has(relativePath)) {
        continue;
      }
      if (parent.kind !== "directory") continue;
      const stats = await this.stat(relativePath);
      if (!stats || stats.isDirectory()) continue;
      if (await this.isOnDiskAs(this.unchangedSpellings(relativePath), stats)) continue;
      await this.inspectCapturedFile(relativePath, stats, entry.oid.length);
      deletions.push(relativePath);
    }
    return deletions;
  }

  private unchangedSpellings(relativePath: string): string[] {
    const { current, target } = this.options;
    const spellings = this.targetSpellings.get(foldedPath(relativePath)) ?? [];
    return spellings.filter((spelling) => isSameEntry(current.get(spelling), target.get(spelling)));
  }

  private async keptRepositories(): Promise<string[]> {
    const { root, current, target } = this.options;
    const kept = new Set(this.nestedRepositories);
    for (const [relativePath, entry] of current) {
      if (entry.mode !== GITLINK_MODE || target.get(relativePath)?.oid === entry.oid) continue;
      const parent = await this.directoryState(path.posix.dirname(relativePath));
      if (parent.kind !== "directory") continue;
      const stats = await this.stat(relativePath);
      if (!stats?.isDirectory()) continue;
      const content = await readdir(path.join(root, relativePath));
      if (content.length > 0) kept.add(relativePath);
    }
    return [...kept];
  }
}

export function planRestore(options: RestorePlanOptions): Promise<RestorePlan> {
  return new RestorePlanner(options).plan();
}
