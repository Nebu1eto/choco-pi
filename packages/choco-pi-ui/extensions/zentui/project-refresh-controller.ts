import { access } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PolishedTuiConfig } from "./config.ts";
import type { EditorOwnership } from "./editor-ownership.ts";
import type { FooterOwnership } from "./footer-ownership.ts";
import { readGitStatus } from "./git.ts";
import type { PackageVersionReadResult } from "./package-version.ts";
import {
  createProjectRefreshScheduler,
  type ProjectRefreshRun,
  type ProjectRefreshScheduler,
  type ScheduleProjectRefreshOptions,
  type StopProjectRefreshInterval,
  startProjectRefreshInterval,
} from "./project-refresh.ts";
import { applyProjectRefreshToState } from "./project-state.ts";
import type { RuntimeReadResult } from "./runtime.ts";
import type { SessionLifecycle } from "./session-lifecycle.ts";
import type { FooterState } from "./state.ts";

type ProjectRefreshTarget = { cwd: string; generation: number };

let runtimeModule: Promise<typeof import("./runtime.ts")> | undefined;
let packageVersionModule: Promise<typeof import("./package-version.ts")> | undefined;

async function readRuntimeInfo(cwd: string): Promise<RuntimeReadResult> {
  runtimeModule ??= import("./runtime.ts");
  return (await runtimeModule).readRuntimeInfo(cwd);
}

async function readPackageVersionResult(cwd: string): Promise<PackageVersionReadResult> {
  packageVersionModule ??= import("./package-version.ts");
  return (await packageVersionModule).readPackageVersionResult(cwd);
}

export type ProjectRefreshHost = {
  readonly lifecycle: SessionLifecycle;
  readonly state: FooterState;
  readonly config: PolishedTuiConfig;
  readonly footer: Pick<FooterOwnership, "references" | "isStarshipOwned">;
  readonly editor: Pick<EditorOwnership, "ownsInstalled" | "reconcileIfDisowned">;
  editorEnabled(): boolean;
  refresh(): void;
};

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function findRepositoryRoot(directory: string): Promise<string | undefined> {
  if (await pathExists(join(directory, ".git"))) return directory;
  const parent = dirname(directory);
  return parent === directory ? undefined : findRepositoryRoot(parent);
}

export class ProjectRefreshController {
  readonly #host: ProjectRefreshHost;
  readonly #scheduler: ProjectRefreshScheduler<ProjectRefreshTarget>;
  #lastProjectCwd: string | undefined;
  #requestedProjectCwd: string | undefined;
  #projectRoot: string | undefined;
  #active = false;
  #stopInterval: StopProjectRefreshInterval = () => {};

  constructor(host: ProjectRefreshHost) {
    this.#host = host;
    this.#scheduler = createProjectRefreshScheduler(
      (target, run) => this.#refreshProjectState(target, run),
      () => {
        host.refresh();
      },
    );
  }

  get projectRoot(): string | undefined {
    return this.#projectRoot;
  }

  resetSession(): void {
    this.#lastProjectCwd = undefined;
    this.#requestedProjectCwd = undefined;
    this.#projectRoot = undefined;
  }

  schedule(ctx: ExtensionContext, options?: ScheduleProjectRefreshOptions): void {
    const generation = this.#host.lifecycle.currentGeneration();
    if (!this.#host.lifecycle.isCurrent(generation)) return;
    const cwd = ctx.cwd;
    this.#requestedProjectCwd = cwd;
    this.#scheduler.schedule({ cwd, generation }, options);
  }

  needsRefresh(): boolean {
    return this.#host.footer.isStarshipOwned() || this.#minimalistProjectRequired();
  }

  stop(): void {
    this.#stopInterval();
    this.#stopInterval = () => {};
    this.#scheduler.stop();
    this.#active = false;
  }

  reconcile(ctx: ExtensionContext, force = false): void {
    if (!this.#host.lifecycle.isCurrent() || !this.needsRefresh()) {
      this.stop();
      return;
    }
    const activated = !this.#active;
    if (activated) this.#startInterval(ctx);
    if (force && !activated) this.#scheduler.invalidate();
    if (force || activated) this.schedule(ctx, { force: true });
  }

  #startInterval(ctx: ExtensionContext): void {
    this.#stopInterval = startProjectRefreshInterval(
      this.#host.config.projectRefreshIntervalMs,
      () => {
        this.#onInterval(ctx);
      },
    );
    this.#active = true;
  }

  #onInterval(ctx: ExtensionContext): void {
    this.#host.editor.reconcileIfDisowned(ctx);
    if (!this.needsRefresh()) {
      this.stop();
      return;
    }
    this.schedule(ctx);
  }

  #minimalistProjectRequired(): boolean {
    const editor = this.#host.config.components.editor;
    const minimalist = editor.styles.minimalist;
    return (
      this.#host.editorEnabled() &&
      this.#host.editor.ownsInstalled() &&
      editor.style === "minimalist" &&
      (minimalist.showGit || minimalist.pathDisplay === "project")
    );
  }

  #readProject(cwd: string) {
    const starship = this.#host.config.components.footer.styles.starship;
    const references = this.#host.footer.references();
    const wantExactTag =
      (references.has("git_commit") && starship.gitCommit.showTag) || references.has("git_tag");
    const wantMetrics =
      references.has("git_metrics") || references.has("git_added") || references.has("git_deleted");
    const wantPackage = references.has("package") || references.has("package_version");
    const wantRuntime = references.has("runtime");
    return Promise.all([
      readGitStatus(cwd, {
        readExactTag: wantExactTag,
        readMetrics: wantMetrics,
        ignoreSubmodules: starship.gitMetrics.ignoreSubmodules,
      }),
      wantRuntime
        ? readRuntimeInfo(cwd)
        : Promise.resolve({ kind: "ok" as const, runtime: undefined }),
      wantPackage
        ? readPackageVersionResult(cwd)
        : Promise.resolve({ kind: "ok" as const, result: null }),
    ]);
  }

  #isCurrentRefresh(run: ProjectRefreshRun, generation: number): boolean {
    return run.isCurrent() && this.#host.lifecycle.isCurrent(generation);
  }

  async #refreshProjectState(
    { cwd, generation }: ProjectRefreshTarget,
    run: ProjectRefreshRun,
  ): Promise<void> {
    if (!this.#isCurrentRefresh(run, generation)) return;
    const [git, runtime, packageVersion] = await this.#readProject(cwd);
    const projectRoot = git.kind === "ok" ? await findRepositoryRoot(resolve(cwd)) : undefined;
    if (!this.#isCurrentRefresh(run, generation) || this.#requestedProjectCwd !== cwd) return;
    this.#projectRoot = projectRoot;
    this.#lastProjectCwd = applyProjectRefreshToState(this.#host.state, {
      cwd,
      previousCwd: this.#lastProjectCwd,
      git,
      runtime,
      packageVersion,
    });
  }
}
