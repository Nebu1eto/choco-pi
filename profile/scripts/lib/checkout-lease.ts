import { randomUUID } from "node:crypto";
import {
  link,
  lstat,
  mkdir,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import {
  publishGeneration,
  readGeneration,
  type RegisterGeneration,
} from "@choco-pi/shared/generation-register";
import { parseJsonValue } from "@choco-pi/shared/json";
import {
  identifyProcess,
  isProcessAlive,
  type ProcessIdentity,
} from "@choco-pi/shared/process-identity";
import { errorCode } from "@choco-pi/shared/value-guards";
import {
  isNumber,
  isRuntimeRecord,
  isString,
  type RuntimeValue,
} from "../../extensions/lib/runtime-values.ts";

export type LeaseMetadata = {
  owner: string;
  checkout: string;
  pid: number;
  acquiredAt: string;
  hostPid?: number;
};

export type Liveness = "live" | "dead" | "unknown";

export type LeaseFiles = {
  mkdir(directory: string): Promise<void>;
  kindOf(file: string): Promise<"directory" | "symlink" | "other">;
  modifiedAt(file: string): Promise<number>;
  readFile(file: string): Promise<string>;
  createFile(file: string): Promise<void>;
  link(existing: string, target: string): Promise<void>;
  symlink(target: string, file: string): Promise<void>;
  readlink(file: string): Promise<string>;
  rename(from: string, to: string): Promise<void>;
  unlink(file: string): Promise<void>;
  remove(directory: string): Promise<void>;
  readGeneration(directory: string): Promise<RegisterGeneration>;
  publishGeneration(directory: string, expected: number, text: string): Promise<boolean>;
  identifySelf(): Promise<ProcessIdentity>;
  isVerifiablyRunning(process: ProcessIdentity): Promise<boolean | undefined>;
};

type LeaseOptions = {
  baseDir: string;
  key: string;
  checkout: string;
  caller: string;
  livenessOf(metadata: LeaseMetadata): Liveness;
  files?: LeaseFiles;
};

export type RefusalReason = "held" | "lost" | "changing" | "foreign";

type LeaseRefusal = {
  status: "refused";
  reason: RefusalReason;
  leaseDir: string;
  metadata?: LeaseMetadata;
};

type AcquireResult =
  | { status: "acquired"; leaseDir: string; reclaimedFrom?: string }
  | { status: "held"; leaseDir: string }
  | LeaseRefusal;

type ReleaseResult = { status: "released" | "available"; leaseDir: string } | LeaseRefusal;

type LeaseStatus = {
  status: "held" | "invalid" | "available";
  leaseDir: string;
  metadata?: LeaseMetadata;
};

type RegisterState = {
  generation: number;
  isFree: boolean;
  isReleasing: boolean;
  metadata: LeaseMetadata | undefined;
};

type SharedPath =
  | { kind: "absent" }
  | { kind: "shield"; target: string }
  | {
      kind: "directory";
      text: string | undefined;
      metadata: LeaseMetadata | undefined;
      isClaim: boolean;
      isBeingWritten: boolean;
    };

type ShieldOutcome =
  | { status: "shielded"; reclaimedFrom?: string }
  | { status: "held"; leaseDir: string }
  | LeaseRefusal;

const PROTOCOL = 2;
const MAX_ROUNDS = 5;
const UNREADABLE_OWNER_GRACE_MS = 30_000;
const UNVERIFIED_RELEASE_GRACE_MS = 60_000;
const FREE_RECORD = `${JSON.stringify({ protocol: PROTOCOL, state: "free" })}\n`;
const GONE = ["ENOENT", "ENOTDIR"];
const OCCUPIED = ["EEXIST", "ENOTEMPTY", "EISDIR", "ENOTDIR", "EPERM"];

export const nodeLeaseFiles: LeaseFiles = {
  mkdir: async (directory) => {
    await mkdir(directory, { recursive: true });
  },
  kindOf: async (file) => {
    const stats = await lstat(file);
    if (stats.isDirectory()) return "directory";
    return stats.isSymbolicLink() ? "symlink" : "other";
  },
  modifiedAt: async (file) => (await lstat(file)).mtimeMs,
  readFile: (file) => readFile(file, "utf8"),
  createFile: (file) => writeFile(file, "", { flag: "wx", mode: 0o600 }),
  link,
  symlink: (target, file) => symlink(target, file),
  readlink: (file) => readlink(file),
  rename,
  unlink,
  remove: (directory) => rm(directory, { recursive: true, force: true }),
  readGeneration,
  publishGeneration,
  identifySelf: () => identifyProcess(process.pid),
  isVerifiablyRunning: async (identity) => {
    if (!(await isProcessAlive(identity))) return false;
    const { started } = await identifyProcess(identity.pid);
    return started !== null && started === identity.started ? true : undefined;
  },
};

function isLeaseMetadata(value: RuntimeValue): value is LeaseMetadata {
  return (
    isRuntimeRecord(value) &&
    isString(value.owner) &&
    isString(value.checkout) &&
    isNumber(value.pid) &&
    isString(value.acquiredAt) &&
    (value.hostPid === undefined ||
      (Number.isInteger(value.hostPid) && isNumber(value.hostPid) && value.hostPid > 0))
  );
}

function parseRecord(text: string | undefined): RuntimeValue {
  if (text === undefined) return undefined;
  try {
    return parseJsonValue(text);
  } catch {
    return undefined;
  }
}

async function attempt(operation: Promise<void>, expected: readonly string[]): Promise<boolean> {
  try {
    await operation;
    return true;
  } catch (error) {
    if (expected.includes(errorCode(error) ?? "")) return false;
    throw error;
  }
}

async function unlessGone<T>(operation: Promise<T>): Promise<T | undefined> {
  try {
    return await operation;
  } catch (error) {
    if (GONE.includes(errorCode(error) ?? "")) return undefined;
    throw error;
  }
}

export class CheckoutLease {
  readonly #sharedPath: string;
  readonly #register: string;
  readonly #options: LeaseOptions;
  readonly #files: LeaseFiles;

  constructor(options: LeaseOptions) {
    this.#sharedPath = path.join(options.baseDir, options.key);
    this.#register = `${this.#sharedPath}.v2`;
    this.#options = options;
    this.#files = options.files ?? nodeLeaseFiles;
  }

  async status(): Promise<LeaseStatus> {
    const register = await this.#readRegister();
    const shared = await this.#inspectSharedPath();
    const earlier = this.#earlierHolder(shared);
    const metadata = this.#holder(register);
    if (metadata && (!earlier || this.#options.livenessOf(metadata) !== "dead")) {
      return { status: "held", leaseDir: this.#register, metadata };
    }
    if (earlier) return { status: "held", leaseDir: this.#sharedPath, metadata: earlier };
    if (!register.isFree) return { status: "invalid", leaseDir: this.#register };
    return {
      status: shared.kind === "directory" ? "invalid" : "available",
      leaseDir: this.#sharedPath,
    };
  }

  async acquire(resolveHostPid: () => Promise<number | undefined>): Promise<AcquireResult> {
    await this.#files.mkdir(this.#options.baseDir);
    const register = await this.#readRegister();
    if (this.#isCallers(this.#holder(register))) {
      if (register.isReleasing) {
        return this.#refusal("changing", this.#register, register.metadata);
      }
      const outcome = await this.#raiseShield(register.generation);
      return outcome.status === "shielded" ? { status: "held", leaseDir: this.#register } : outcome;
    }
    if (register.isReleasing || (!register.isFree && !this.#isDead(register.metadata))) {
      return this.#refusal("held", this.#register, register.metadata);
    }
    const shared = await this.#inspectSharedPath();
    const earlier = this.#earlierHolder(shared);
    if (this.#isCallers(earlier)) return { status: "held", leaseDir: this.#sharedPath };
    if (this.#blocks(shared)) return this.#refusal("held", this.#sharedPath, earlier);

    const text = this.#heldRecord(await resolveHostPid());
    if (!(await this.#files.publishGeneration(this.#register, register.generation, text))) {
      return this.#refusal("lost", this.#register, (await this.#readRegister()).metadata);
    }
    const generation = register.generation + 1;
    try {
      const outcome = await this.#raiseShield(generation);
      if (outcome.status !== "shielded") return outcome;
      const reclaimedFrom = outcome.reclaimedFrom ?? this.#holder(register)?.owner;
      return { status: "acquired", leaseDir: this.#register, reclaimedFrom };
    } catch (error) {
      await this.#publishFree(generation).catch(() => false);
      throw error;
    }
  }

  async release(): Promise<ReleaseResult> {
    for (let round = 0; round < MAX_ROUNDS; round += 1) {
      const register = await this.#readRegister();
      const shared = await this.#inspectSharedPath();
      const holdsRegister = this.#isCallers(register.metadata);
      if (!holdsRegister && !this.#isCallers(this.#earlierHolder(shared))) {
        return this.#nothingToRelease(register, shared);
      }
      if (register.isReleasing) break;
      if (!holdsRegister && !register.isFree && !this.#isDead(register.metadata)) break;
      if (await this.#releaseGeneration(register.generation)) {
        return { status: "released", leaseDir: this.#sharedPath };
      }
    }
    return this.#refusal("changing", this.#sharedPath);
  }

  async #releaseGeneration(expected: number): Promise<boolean> {
    const text = this.#releasingRecord(await this.#files.identifySelf());
    if (!(await this.#files.publishGeneration(this.#register, expected, text))) return false;
    const isCleared = await this.#clearSharedPath(expected + 1);
    await this.#publishFree(expected + 1);
    return isCleared;
  }

  async #clearSharedPath(generation: number): Promise<boolean> {
    for (let round = 0; round < MAX_ROUNDS; round += 1) {
      const shared = await this.#inspectSharedPath();
      const latest = await this.#files.readGeneration(this.#register);
      if (shared.kind === "absent" || latest.generation !== generation) return true;
      if (shared.kind === "shield") {
        await attempt(this.#files.unlink(this.#sharedPath), ["ENOENT", "EISDIR", "EPERM"]);
        return true;
      }
      if (!this.#isCallers(shared.metadata)) return true;
      if (await this.#retireDirectory(shared.text)) return true;
    }
    return false;
  }

  #nothingToRelease(register: RegisterState, shared: SharedPath): ReleaseResult {
    if (!register.isFree) return this.#refusal("foreign", this.#register, register.metadata);
    if (shared.kind !== "directory") return { status: "available", leaseDir: this.#sharedPath };
    return this.#refusal("foreign", this.#sharedPath, shared.metadata);
  }

  async #raiseShield(generation: number): Promise<ShieldOutcome> {
    await attempt(
      this.#files.symlink(
        path.join("..", this.#options.key),
        path.join(this.#register, "owner.json"),
      ),
      ["EEXIST"],
    );
    const target = this.#shieldTarget(generation);
    let reclaimedFrom: string | undefined;
    for (let round = 0; round < MAX_ROUNDS; round += 1) {
      const shared = await this.#inspectSharedPath();
      if (shared.kind === "directory") {
        const earlier = this.#earlierHolder(shared);
        if (this.#blocks(shared)) {
          await this.#publishFree(generation);
          return this.#isCallers(earlier)
            ? { status: "held", leaseDir: this.#sharedPath }
            : this.#refusal("held", this.#sharedPath, earlier);
        }
        if (await this.#clearDirectory(shared.text, generation)) {
          reclaimedFrom ??= earlier?.owner;
        }
      } else if (await this.#placeShield(shared, target)) {
        return this.#confirmHeld(generation, reclaimedFrom);
      }
    }
    await this.#publishFree(generation);
    return this.#refusal("changing", this.#sharedPath);
  }

  async #confirmHeld(
    generation: number,
    reclaimedFrom: string | undefined,
  ): Promise<ShieldOutcome> {
    const latest = await this.#readRegister();
    if (latest.generation === generation) return { status: "shielded", reclaimedFrom };
    if (latest.isFree && (await this.#inspectSharedPath()).kind === "shield") {
      await this.#releaseGeneration(latest.generation);
    }
    return this.#refusal("lost", this.#register, latest.metadata);
  }

  async #placeShield(
    shared: Exclude<SharedPath, { kind: "directory" }>,
    target: string,
  ): Promise<boolean> {
    if (shared.kind === "absent") {
      return attempt(this.#files.symlink(target, this.#sharedPath), ["EEXIST"]);
    }
    if (shared.target === target) return true;
    const replacement = `${this.#sharedPath}.shield-${randomUUID()}`;
    await this.#files.symlink(target, replacement);
    if (await attempt(this.#files.rename(replacement, this.#sharedPath), OCCUPIED)) return true;
    await this.#files.unlink(replacement);
    return false;
  }

  async #clearDirectory(text: string | undefined, generation: number): Promise<boolean> {
    if (text !== undefined) return this.#retireDirectory(text);
    const record = path.join(this.#options.baseDir, this.#shieldTarget(generation));
    const ownerFile = path.join(this.#sharedPath, "owner.json");
    if (!(await attempt(this.#files.link(record, ownerFile), ["EEXIST", ...GONE]))) return false;
    return this.#retireDirectory(await unlessGone(this.#files.readFile(record)));
  }

  async #retireDirectory(judged: string | undefined): Promise<boolean> {
    const marker = path.join(this.#sharedPath, "v2-claim.json");
    try {
      await this.#files.createFile(marker);
    } catch (error) {
      const code = errorCode(error) ?? "";
      if (GONE.includes(code)) return false;
      if (code !== "EEXIST") throw error;
    }
    if ((await this.#ownerText(this.#sharedPath)) !== judged) {
      await attempt(this.#files.unlink(marker), GONE);
      return false;
    }
    const retired = `${this.#sharedPath}.retired-${randomUUID()}`;
    const directoryOnly = `${this.#sharedPath}${path.sep}`;
    if (!(await attempt(this.#files.rename(directoryOnly, retired), GONE))) return false;
    if (await this.#isRetired(retired, judged)) {
      await this.#files.remove(retired).catch(() => undefined);
      return true;
    }
    await attempt(this.#files.unlink(path.join(retired, "v2-claim.json")), GONE);
    await attempt(this.#files.rename(retired, this.#sharedPath), OCCUPIED);
    return false;
  }

  async #isRetired(retired: string, judged: string | undefined): Promise<boolean> {
    const marker = await unlessGone(this.#files.kindOf(path.join(retired, "v2-claim.json")));
    if (marker === undefined) return false;
    const text = await this.#ownerText(retired);
    return text === undefined || text === judged;
  }

  async #inspectSharedPath(): Promise<SharedPath> {
    const kind = await unlessGone(this.#files.kindOf(this.#sharedPath));
    if (kind === undefined) return { kind: "absent" };
    if (kind === "symlink") {
      const target = await this.#files.readlink(this.#sharedPath).catch(() => "");
      return { kind: "shield", target };
    }
    const text = await this.#ownerText(this.#sharedPath);
    const value = parseRecord(text);
    const metadata = isLeaseMetadata(value) ? value : undefined;
    return {
      kind: "directory",
      text,
      metadata,
      isClaim: isRuntimeRecord(value) && value.protocol === PROTOCOL,
      isBeingWritten: text !== undefined && !metadata && (await this.#isOwnerFileRecent()),
    };
  }

  async #isOwnerFileRecent(): Promise<boolean> {
    const ownerFile = path.join(this.#sharedPath, "owner.json");
    const modifiedAt = await unlessGone(this.#files.modifiedAt(ownerFile));
    return modifiedAt !== undefined && Date.now() - modifiedAt < UNREADABLE_OWNER_GRACE_MS;
  }

  #earlierHolder(shared: SharedPath): LeaseMetadata | undefined {
    return shared.kind === "directory" && !shared.isClaim ? shared.metadata : undefined;
  }

  #blocks(shared: SharedPath): boolean {
    if (shared.kind !== "directory") return false;
    const earlier = this.#earlierHolder(shared);
    return shared.isBeingWritten || (earlier !== undefined && !this.#isDead(earlier));
  }

  #holder(register: RegisterState): LeaseMetadata | undefined {
    return register.isFree ? undefined : register.metadata;
  }

  #isDead(metadata: LeaseMetadata | undefined): boolean {
    return metadata !== undefined && this.#options.livenessOf(metadata) === "dead";
  }

  #isCallers(metadata: LeaseMetadata | undefined): boolean {
    return metadata?.owner === this.#options.caller && metadata.checkout === this.#options.checkout;
  }

  #ownerText(directory: string): Promise<string | undefined> {
    return unlessGone(this.#files.readFile(path.join(directory, "owner.json")));
  }

  #shieldTarget(generation: number): string {
    return path.join(path.basename(this.#register), `gen-${generation}.json`);
  }

  #metadata(): LeaseMetadata {
    return {
      owner: this.#options.caller,
      checkout: this.#options.checkout,
      pid: process.pid,
      acquiredAt: new Date().toISOString(),
    };
  }

  #heldRecord(hostPid: number | undefined): string {
    const metadata = this.#metadata();
    if (hostPid !== undefined) metadata.hostPid = hostPid;
    return `${JSON.stringify({ protocol: PROTOCOL, state: "held", ...metadata }, null, 2)}\n`;
  }

  #releasingRecord(releaser: ProcessIdentity): string {
    const record = { protocol: PROTOCOL, state: "releasing", ...this.#metadata(), releaser };
    return `${JSON.stringify(record, null, 2)}\n`;
  }

  #publishFree(generation: number): Promise<boolean> {
    return this.#files.publishGeneration(this.#register, generation, FREE_RECORD);
  }

  async #readRegister(): Promise<RegisterState> {
    const { generation, text } = await this.#files.readGeneration(this.#register);
    const value = parseRecord(text);
    const metadata = isLeaseMetadata(value) ? value : undefined;
    const state = isRuntimeRecord(value) ? value.state : undefined;
    const isReleasing =
      state === "releasing" && metadata !== undefined && (await this.#isReleaserRunning(value));
    const isFree =
      text === undefined || state === "free" || (state === "releasing" && !isReleasing);
    return { generation, isFree, isReleasing, metadata };
  }

  async #isReleaserRunning(record: RuntimeValue): Promise<boolean> {
    if (!isRuntimeRecord(record) || !isRuntimeRecord(record.releaser)) return false;
    const { pid, started } = record.releaser;
    if (!isNumber(pid)) return false;
    const releaser = { pid, started: isString(started) ? started : null };
    const isRunning = await this.#files.isVerifiablyRunning(releaser);
    if (isRunning !== undefined) return isRunning;
    const startedAt = isString(record.acquiredAt) ? Date.parse(record.acquiredAt) : Number.NaN;
    return Math.abs(Date.now() - startedAt) < UNVERIFIED_RELEASE_GRACE_MS;
  }

  #refusal(reason: RefusalReason, leaseDir: string, metadata?: LeaseMetadata): LeaseRefusal {
    return { status: "refused", reason, leaseDir, metadata };
  }
}
