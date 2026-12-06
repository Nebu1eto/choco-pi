import { errorMessage } from "@choco-pi/shared/value-guards";
import { propertiesWhen } from "../lib/runtime-values.ts";
import { createLifecycleOwner, rethrowUnlessStaleContext } from "../lib/lifecycle.ts";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import {
  copyToClipboard,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { createSessionCheckpointProvider } from "./adapters/session-checkpoints.ts";
import { loadReviewConfig } from "./core/config.ts";
import {
  DiffLoadCancelledError,
  loadDiffModel,
  type LoadDiffModelOptions,
} from "../lib/changes/git/load-model.ts";
import type { DiffLimits } from "../lib/changes/git/limits.ts";
import type { DiffSource } from "../lib/changes/git/model.ts";
import { readRecords, summarizeFindings } from "../lib/changes/findings.ts";
import { isSensitiveFile } from "../lib/changes/sensitive.ts";
import { SCRATCH_DIR_ENV, scratchDirForSession } from "../lib/scratch-path.ts";
import {
  sanitizeTerminalLines,
  sanitizeTerminalText as safe,
} from "../lib/changes/terminal-text.ts";
import { parseGitDiff } from "../lib/changes/patch.ts";
import {
  defaultExecRunner,
  listBranches,
  repositoryRoot,
  resolveBranchTarget,
} from "./core/git.ts";
import {
  describeSubmissionPlan,
  eventForVerdict,
  prepareReviewSubmission,
  submitReviewPlan,
  type PullRequestRef,
  type ReviewSubmissionPlan,
} from "./core/github.ts";
import { assessDiff } from "./core/heuristics.ts";
import {
  disposePullRequestWorktree,
  listPullRequests,
  resolvePullRequestTarget,
  type PullRequestMetadata,
  type PullRequestReview,
} from "./core/pr.ts";
import { createReviewStore, repoKey, stopReviewRecordCleanup, targetKey } from "./core/store.ts";
import type {
  DiffFile,
  DiffModel,
  ExecRunner,
  ResolvedReviewConfig,
  ReviewRecord,
  ReviewStore,
  ReviewTarget,
  SessionCheckpointProvider,
} from "./core/types.ts";
import type {
  OpenReviewViewOptions,
  RevealedFile,
  RevealFile,
  ReviewFindings,
  ReviewViewResult,
} from "./ui/review-view.ts";
import { describeReviewTarget, pickReviewRecord } from "./ui/target-picker.ts";
import { installToolDiffRendering } from "./ui/tool-diff.ts";

export const REVIEW_ASSIST_COMMAND = "review-assist";

type ReviewViewModule = typeof import("./ui/review-view.ts");
type OpenReviewView = ReviewViewModule["openReviewView"];
type HeadlessModule = typeof import("./headless.ts");
type TargetChoiceModule = typeof import("./ui/target-choice.ts");
type ChangesViewModule = typeof import("../lib/changes/view/changes-view.ts");

let reviewViewModule: Promise<ReviewViewModule> | undefined;
let headlessModule: Promise<HeadlessModule> | undefined;
let targetChoiceModule: Promise<TargetChoiceModule> | undefined;
let changesViewModule: Promise<ChangesViewModule> | undefined;

function loadReviewView(): Promise<ReviewViewModule> {
  reviewViewModule ??= import("./ui/review-view.ts").catch((cause: unknown) => {
    reviewViewModule = undefined;
    throw cause;
  });
  return reviewViewModule;
}

function loadHeadless(): Promise<HeadlessModule> {
  headlessModule ??= import("./headless.ts").catch((cause: unknown) => {
    headlessModule = undefined;
    throw cause;
  });
  return headlessModule;
}

function loadTargetChoice(): Promise<TargetChoiceModule> {
  targetChoiceModule ??= import("./ui/target-choice.ts").catch((cause: unknown) => {
    targetChoiceModule = undefined;
    throw cause;
  });
  return targetChoiceModule;
}

function loadChangesView(): Promise<ChangesViewModule> {
  changesViewModule ??= import("../lib/changes/view/changes-view.ts").catch((cause: unknown) => {
    changesViewModule = undefined;
    throw cause;
  });
  return changesViewModule;
}

const openReviewView: OpenReviewView = async (options) => {
  const reviewView = await loadReviewView();
  return reviewView.openReviewView(options);
};

function safeLines(text: string): string {
  return sanitizeTerminalLines(text, "picture");
}

export const REVIEW_USAGE =
  "Usage: /review-assist [session [turn <n>] | branch <base> [target] | uncommitted | resume | pr <number>]";

export const REVIEW_DIFF_LIMITS: Partial<DiffLimits> = {
  timeoutMs: 30_000,
  maxFileBytes: 1024 * 1024,
  maxFiles: 2_000,
};

export const UNCOMMITTED_TARGET = { kind: "branch", base: "HEAD" } as const satisfies ReviewTarget;

export type ParsedReviewCommand =
  | { ok: true; action: "pick" }
  | { ok: true; action: "resume" }
  | { ok: true; action: "review"; target: ReviewTarget }
  | { ok: false; message: string };

function invalid(message: string): ParsedReviewCommand {
  return { ok: false, message: `${message} ${REVIEW_USAGE}` };
}

type CommandParser = (tokens: readonly string[], sessionId: string) => ParsedReviewCommand;

function parseSessionCommand(tokens: readonly string[], sessionId: string): ParsedReviewCommand {
  if (tokens.length === 1) {
    return { ok: true, action: "review", target: { kind: "session", sessionId } };
  }
  if (tokens.length !== 3 || tokens[1]?.toLowerCase() !== "turn") {
    return invalid("Session review accepts either no argument or 'turn <n>'.");
  }
  const value = tokens[2] ?? "";
  const turnIndex = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(turnIndex) || turnIndex < 1)
    return invalid(
      "The session turn must be a positive integer (1 is the first checkpointed turn).",
    );
  return { ok: true, action: "review", target: { kind: "session-turn", sessionId, turnIndex } };
}

function parseBranchCommand(tokens: readonly string[]): ParsedReviewCommand {
  if (tokens.length !== 2 && tokens.length !== 3) {
    return invalid("Branch review requires a base and accepts one optional target revision.");
  }
  return {
    ok: true,
    action: "review",
    target: {
      kind: "branch",
      base: tokens[1],
      ...propertiesWhen(tokens[2], () => ({ target: tokens[2] })),
    },
  };
}

function parseResumeCommand(tokens: readonly string[]): ParsedReviewCommand {
  return tokens.length === 1
    ? { ok: true, action: "resume" }
    : invalid("Resume does not accept an argument; choose the record from the picker.");
}

function parseUncommittedCommand(tokens: readonly string[]): ParsedReviewCommand {
  return tokens.length === 1
    ? { ok: true, action: "review", target: { ...UNCOMMITTED_TARGET } }
    : invalid("Uncommitted review does not accept an argument.");
}

function parsePullRequestCommand(tokens: readonly string[]): ParsedReviewCommand {
  const number = tokens.length === 2 && /^\d+$/.test(tokens[1] ?? "") ? Number(tokens[1]) : 0;
  if (!Number.isSafeInteger(number) || number <= 0) {
    return invalid("Pull request review requires a positive pull request number.");
  }
  return { ok: true, action: "review", target: { kind: "pr", number } };
}

const COMMAND_PARSERS: ReadonlyMap<string, CommandParser> = new Map<string, CommandParser>([
  ["session", parseSessionCommand],
  ["branch", parseBranchCommand],
  ["resume", parseResumeCommand],
  ["uncommitted", parseUncommittedCommand],
  ["pr", parsePullRequestCommand],
]);

export function parseReviewCommand(argumentText: string, sessionId: string): ParsedReviewCommand {
  const tokens = argumentText.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return { ok: true, action: "pick" };
  const parse = COMMAND_PARSERS.get(tokens[0]?.toLowerCase() ?? "");
  return parse ? parse(tokens, sessionId) : invalid(`Unknown review target '${tokens[0]}'.`);
}

export type ReviewExtensionDependencies = {
  runner?: ExecRunner;
  store?: ReviewStore;
  loadConfig?: typeof loadReviewConfig;
  openView?: OpenReviewView;
  reviewDirectory?: string;
  now?: () => string;
  stopRecordCleanup?: () => void;
};

type CompletionContext = Pick<ExtensionContext, "cwd" | "sessionManager">;

function checkpointProvider(pi: ExtensionAPI, ctx: CompletionContext): SessionCheckpointProvider {
  return createSessionCheckpointProvider({
    entries: () => ctx.sessionManager.getBranch(),
    sessionEntries: () => ctx.sessionManager.getEntries(),
    appendEntry: (customType, record) => {
      pi.appendEntry(customType, record);
    },
  });
}

function currentSessionId(ctx: CompletionContext): string {
  return ctx.sessionManager.getSessionId();
}

export type TargetDiffReader = (
  root: string,
  target: ReviewTarget,
  provider: SessionCheckpointProvider,
  runner: ExecRunner,
  isCurrent?: () => boolean,
) => Promise<DiffModel>;

const NO_CHECKPOINTS =
  "No file checkpoints are available in this session. Session review needs checkpoints captured at turn start; branch review remains available.";

const LEGACY_TURN = 0;

async function sourceForTarget(
  root: string,
  target: Exclude<ReviewTarget, { kind: "pr" }>,
  provider: SessionCheckpointProvider,
  runner: ExecRunner,
): Promise<DiffSource> {
  if (target.kind === "branch") {
    if (target.target === undefined) return { kind: "branch-base", base: target.base };
    const resolved = await resolveBranchTarget(root, target, runner);
    return {
      kind: "range",
      base: resolved.baseSha,
      head: resolved.headSha,
      label: `${target.base}…${target.target}`,
    };
  }

  const turns = await provider.listTurns();
  if (target.kind === "session") {
    const baseline = await provider.sessionBaseline?.();
    if (baseline ? baseline.kind === "none" : turns.length === 0) throw new Error(NO_CHECKPOINTS);
    return { kind: "session" };
  }
  if (turns.length === 0) throw new Error(NO_CHECKPOINTS);
  const legacy = target.turnIndex === LEGACY_TURN;
  const position = legacy ? 1 : target.turnIndex;
  const turn = turns.find((candidate) => candidate.turnIndex === position);
  if (!turn) {
    throw new Error(
      `Session turn ${target.turnIndex} has no file checkpoint. Available turns: ${turns.map((candidate) => candidate.turnIndex).join(", ")}.`,
    );
  }
  const next = legacy ? undefined : turns.find((candidate) => candidate.turnIndex === position + 1);
  if (next) return { kind: "range", base: turn.tree, head: next.tree, label: `turn ${position}` };
  return { kind: "since-checkpoint", checkpointId: turn.tree, label: `turn ${position}` };
}

async function includesWorkingTree(
  target: ReviewTarget,
  provider: SessionCheckpointProvider,
): Promise<boolean> {
  if (target.kind === "pr") return false;
  if (target.kind === "branch") return target.target === undefined;
  if (target.kind === "session") return true;
  if (target.turnIndex === LEGACY_TURN) return true;
  const turns = await provider.listTurns();
  return !turns.some((turn) => turn.turnIndex > target.turnIndex);
}

async function loadTarget(
  exec: ExecRunner | undefined,
  root: string,
  target: ReviewTarget,
  provider: SessionCheckpointProvider,
  runner: ExecRunner,
  isCurrent: () => boolean,
  onlyPath: string | undefined,
): Promise<DiffModel> {
  if (target.kind === "pr") throw new Error("Pull request review arrives in a later phase.");
  const source = await sourceForTarget(root, target, provider, runner);
  if (!isCurrent()) throw new DiffLoadCancelledError();
  const options: LoadDiffModelOptions = {
    cwd: root,
    source,
    limits: REVIEW_DIFF_LIMITS,
    turns: provider,
    isCurrent,
  };
  if (onlyPath === undefined) options.skipContents = isSensitiveFile;
  else options.onlyPath = onlyPath;
  if (exec !== undefined) options.exec = exec;
  return (await loadDiffModel(options)).model;
}

export function createTargetDiffReader(exec: ExecRunner | undefined): TargetDiffReader {
  return (root, target, provider, runner, isCurrent = () => true) =>
    loadTarget(exec, root, target, provider, runner, isCurrent, undefined);
}

function createRevealReader(
  exec: ExecRunner | undefined,
  root: string,
  target: ReviewTarget,
  provider: SessionCheckpointProvider,
  runner: ExecRunner,
  isCurrent: () => boolean,
): RevealFile {
  return async (path) => {
    const model = await loadTarget(exec, root, target, provider, runner, isCurrent, path);
    const file = model.files.find((candidate) => candidate.path === path);
    const notice = model.notices?.find((candidate) => candidate.path === path)?.message;
    const revealed: RevealedFile = {};
    if (file) revealed.file = file;
    if (notice !== undefined) revealed.notice = notice;
    return revealed;
  };
}

export type HiddenSensitiveModel = { model: DiffModel; reveal: RevealFile };

export function hideSensitiveFiles(model: DiffModel): HiddenSensitiveModel {
  const withheld = new Map<string, DiffFile>();
  const files = model.files.map((file) => {
    if (!isSensitiveFile(file)) return file;
    withheld.set(file.path, file);
    return { ...file, hunks: [] };
  });
  const hidden: DiffModel = { ...model, files };
  if (withheld.size > 0) hidden.hidden = [...withheld.keys()];
  return {
    model: hidden,
    reveal: (path) => {
      const file = withheld.get(path);
      return Promise.resolve(file ? { file } : {});
    },
  };
}

async function loadOrCreateRecord(
  store: ReviewStore,
  repository: string,
  target: ReviewTarget,
  model: DiffModel,
  now: () => string,
  preferred?: ReviewRecord,
): Promise<ReviewRecord> {
  const existing = preferred ?? (await store.load(repository, targetKey(target)));
  if (existing) {
    const preservePullRequestHead = target.kind === "pr";
    return {
      ...existing,
      target,
      baseSha: preservePullRequestHead ? existing.baseSha : model.baseSha,
      headSha: preservePullRequestHead ? existing.headSha : model.headSha,
      cursor: { ...existing.cursor, lastHeadSha: model.headSha },
    };
  }
  const timestamp = now();
  return {
    version: 1,
    repoKey: repository,
    target,
    baseSha: model.baseSha,
    headSha: model.headSha,
    cursor: { reviewedHunkIds: [], lastHeadSha: model.headSha },
    comments: [],
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

function scratchDirOf(sessionId: string): string | undefined {
  const inherited = process.env[SCRATCH_DIR_ENV];
  if (inherited) return inherited;
  return sessionId ? scratchDirForSession(sessionId) : undefined;
}

async function readFindings(
  scratch: string,
  root: string,
  paths: readonly string[],
): Promise<ReviewFindings> {
  const listing = await readRecords(scratch).catch((cause: unknown) => ({
    tasks: [],
    errors: [`Cannot read the review records: ${errorMessage(cause)}`],
  }));
  const recorded = summarizeFindings(listing);
  const { normalizeFindingPath } = await loadChangesView();
  const listed = new Set(paths);
  const changeTimes = new Map<string, number | null>();
  for (const finding of recorded.findings) {
    const path = normalizeFindingPath(finding.path, root);
    if (!listed.has(path) || changeTimes.has(path)) continue;
    changeTimes.set(
      path,
      await lstat(join(root, path)).then(
        (stat) => stat.mtimeMs,
        () => null,
      ),
    );
  }
  return { recorded, changeTimes };
}

function recordCompletion(record: ReviewRecord): AutocompleteItem {
  return {
    value: "resume",
    label: safe(describeReviewTarget(record.target)),
    description: `Updated ${new Date(record.updatedAt).toLocaleString()}`,
  };
}

function pullRequestCompletion(pullRequest: PullRequestMetadata): AutocompleteItem {
  const author = pullRequest.author?.login ? ` by @${pullRequest.author.login}` : "";
  return {
    value: `pr ${pullRequest.number}`,
    label: safe(`#${pullRequest.number} ${pullRequest.title}`),
    description: safe(`Base: ${pullRequest.baseRefName}${author}`),
  };
}

function topLevelCompletions(prefix: string): AutocompleteItem[] | null {
  const candidates = [
    {
      value: "session",
      label: "session",
      description: "Review changes from the current Pi session",
    },
    { value: "branch", label: "branch", description: "Review a merge-base Git range" },
    {
      value: "uncommitted",
      label: "uncommitted",
      description: "Review uncommitted changes against HEAD",
    },
    { value: "resume", label: "resume", description: "Resume a saved review" },
    { value: "pr", label: "pr", description: "Review an open GitHub pull request" },
  ];
  const normalized = prefix.toLowerCase();
  const matches = candidates.filter((candidate) => candidate.value.startsWith(normalized));
  return matches.length > 0 ? matches : null;
}

type CompletionRequest = {
  tokens: string[];
  trailingSpace: boolean;
  ctx: CompletionContext;
  store: ReviewStore;
  runner: ExecRunner;
};

type Completions = AutocompleteItem[] | null;

function turnKeywordCompletion(tokens: readonly string[]): Completions {
  const partial = tokens.length === 2 ? tokens[1].toLowerCase() : "";
  return "turn".startsWith(partial)
    ? [{ value: "session turn", label: "turn", description: "Review one checkpointed turn" }]
    : null;
}

async function sessionCompletions(request: CompletionRequest): Promise<Completions> {
  const { tokens, trailingSpace, ctx } = request;
  if (tokens.length === 1 || (tokens.length === 2 && !trailingSpace)) {
    return turnKeywordCompletion(tokens);
  }
  if (
    tokens[1]?.toLowerCase() !== "turn" ||
    tokens.length > 3 ||
    (tokens.length === 3 && trailingSpace)
  )
    return null;
  const partial = tokens.length === 3 ? tokens[2] : "";
  const turns = await createSessionCheckpointProvider({
    entries: () => ctx.sessionManager.getBranch(),
  }).listTurns();
  const matches = turns.filter((turn) => String(turn.turnIndex).startsWith(partial));
  if (matches.length === 0) return null;
  return matches.map((turn) => ({
    value: `session turn ${turn.turnIndex}`,
    label: String(turn.turnIndex),
    description: safe(turn.label),
  }));
}

async function branchCompletions(request: CompletionRequest): Promise<Completions> {
  const { tokens, trailingSpace, ctx, runner } = request;
  if (tokens.length > 3 || (tokens.length === 3 && trailingSpace)) return null;
  const root = await repositoryRoot(ctx.cwd, runner);
  const branches = await listBranches(root, runner);
  const completingTarget = (tokens.length === 2 && trailingSpace) || tokens.length === 3;
  const partial = (completingTarget ? tokens[2] : tokens[1]) ?? "";
  const prefix = completingTarget ? `branch ${tokens[1]} ` : "branch ";
  const matches = branches.filter((branch) =>
    branch.toLowerCase().startsWith(partial.toLowerCase()),
  );
  if (matches.length === 0) return null;
  return matches.map((branch) => ({ value: `${prefix}${branch}`, label: safe(branch) }));
}

function exceedsSingleArgument({ tokens, trailingSpace }: CompletionRequest): boolean {
  return tokens.length > 2 || (tokens.length === 2 && trailingSpace);
}

async function resumeCompletions(request: CompletionRequest): Promise<Completions> {
  if (exceedsSingleArgument(request)) return null;
  const { tokens, ctx, runner, store } = request;
  const partial = tokens.length === 2 ? tokens[1].toLowerCase() : "";
  const root = await repositoryRoot(ctx.cwd, runner);
  const repository = repoKey(root);
  const records = [...(await store.list(repository))]
    .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
    .filter((record) => describeReviewTarget(record.target).toLowerCase().includes(partial));
  return records.length > 0 ? records.map(recordCompletion) : null;
}

async function pullRequestCompletions(request: CompletionRequest): Promise<Completions> {
  if (exceedsSingleArgument(request)) return null;
  const { tokens, ctx, runner } = request;
  const partial = tokens.length === 2 ? tokens[1] : "";
  const root = await repositoryRoot(ctx.cwd, runner);
  const pullRequests = await listPullRequests(root, runner);
  const matches = pullRequests.filter((pullRequest) =>
    String(pullRequest.number).startsWith(partial),
  );
  return matches.length > 0 ? matches.map(pullRequestCompletion) : null;
}

const COMMAND_COMPLETERS: ReadonlyMap<
  string,
  (request: CompletionRequest) => Promise<Completions>
> = new Map([
  ["session", sessionCompletions],
  ["branch", branchCompletions],
  ["resume", resumeCompletions],
  ["pr", pullRequestCompletions],
]);

async function argumentCompletions(
  argumentPrefix: string,
  ctx: CompletionContext | undefined,
  store: ReviewStore,
  runner: ExecRunner,
): Promise<Completions> {
  try {
    const normalized = argumentPrefix.trimStart();
    if (!normalized.includes(" ") && !normalized.includes("\t")) {
      return topLevelCompletions(normalized);
    }
    if (!ctx) return null;
    const tokens = normalized.trim().split(/\s+/).filter(Boolean);
    const complete = COMMAND_COMPLETERS.get(tokens[0]?.toLowerCase() ?? "");
    if (!complete) return null;
    return await complete({ tokens, trailingSpace: /\s$/.test(normalized), ctx, store, runner });
  } catch {
    return null;
  }
}

function pullRequestRef(review: PullRequestReview): PullRequestRef {
  let url: URL;
  try {
    url = new URL(review.metadata.url);
  } catch {
    throw new Error(`Pull request #${review.metadata.number} has an invalid GitHub URL.`);
  }
  const segments = url.pathname.split("/").filter(Boolean);
  if (
    segments.length < 4 ||
    segments[2] !== "pull" ||
    Number(segments[3]) !== review.metadata.number
  ) {
    throw new Error(`Pull request #${review.metadata.number} has an unexpected GitHub URL.`);
  }
  return { owner: segments[0], repo: segments[1], number: review.metadata.number };
}

async function loadPullRequestHeadDiff(
  root: string,
  target: Extract<ReviewTarget, { kind: "pr" }>,
  headSha: string,
  runner: ExecRunner,
  reviewDirectory?: string,
): Promise<DiffModel> {
  const review = await resolvePullRequestTarget(root, target, {
    runner,
    ...propertiesWhen(!(reviewDirectory === undefined), () => ({ reviewDirectory })),
  });
  try {
    if (review.headSha !== headSha) {
      throw new Error(
        `Pull request #${target.number} changed again while its comments were being relocated. Retry before submitting.`,
      );
    }
    return parseGitDiff(review.rawDiff, review.baseSha, review.headSha);
  } finally {
    await disposePullRequestWorktree(review, runner);
  }
}

function keepMarkdownOffline(
  ctx: ExtensionCommandContext,
  result: ReviewViewResult,
  message: string,
  type: "warning" | "error",
): void {
  if (result.markdown) ctx.ui.setEditorText(result.markdown);
  ctx.ui.notify(
    safeLines(
      `${message} The local review record was kept${result.markdown ? ", and its Markdown was placed in the input editor" : ""}.`,
    ),
    type,
  );
}

async function submitPullRequestReview(
  ctx: ExtensionCommandContext,
  result: ReviewViewResult,
  review: PullRequestReview,
  runner: ExecRunner,
  reviewDirectory?: string,
): Promise<void> {
  let plan: ReviewSubmissionPlan;
  try {
    plan = await prepareReviewSubmission(
      {
        record: result.record,
        pullRequest: pullRequestRef(review),
        event: eventForVerdict(result.record.verdict),
        ...propertiesWhen(result.expandedContext, () => ({
          expandedContext: result.expandedContext,
        })),
      },
      {
        cwd: review.repositoryRoot,
        runner,
        reviewedDiff: parseGitDiff(review.rawDiff, review.baseSha, review.headSha),
        loadHeadDiff: (headSha) =>
          loadPullRequestHeadDiff(
            review.repositoryRoot,
            { kind: "pr", number: review.metadata.number },
            headSha,
            runner,
            reviewDirectory,
          ),
      },
    );
  } catch (error) {
    keepMarkdownOffline(
      ctx,
      result,
      `Review submission could not be prepared: ${error instanceof Error ? error.message : String(error)}`,
      "error",
    );
    return;
  }

  if (plan.requiresConfirmation) {
    const selected = await ctx.ui.select(describeSubmissionPlan(plan), [
      "Submit to GitHub",
      "Keep local review and export Markdown",
    ]);
    if (selected !== "Submit to GitHub") {
      keepMarkdownOffline(ctx, result, "Nothing was submitted.", "warning");
      return;
    }
  } else if (plan.headMoved || plan.relocatedCount > 0 || plan.demotedCount > 0) {
    ctx.ui.notify(safeLines(describeSubmissionPlan(plan)), "warning");
  }

  try {
    const submitted = await submitReviewPlan(plan, {
      confirmed: plan.requiresConfirmation,
      cwd: review.repositoryRoot,
      runner,
    });
    const location = submitted.htmlUrl ? ` ${submitted.htmlUrl}` : "";
    ctx.ui.notify(
      submitted.draft
        ? `Pending review draft created on GitHub.${location}`
        : `Pull request review submitted to GitHub.${location}`,
      "info",
    );
  } catch (error) {
    keepMarkdownOffline(
      ctx,
      result,
      `Review submission failed: ${error instanceof Error ? error.message : String(error)}`,
      "error",
    );
  }
}

type ReviewServices = {
  pi: ExtensionAPI;
  dependencies: ReviewExtensionDependencies;
  runner: ExecRunner;
  readTargetDiff: TargetDiffReader;
  store: ReviewStore;
  readConfig: typeof loadReviewConfig;
  showView: OpenReviewView;
  now: () => string;
  useConfig: (config: ResolvedReviewConfig) => void;
};

type ReviewCommand = {
  services: ReviewServices;
  ctx: ExtensionCommandContext;
  isCurrent: () => boolean;
};

type ChosenTarget = { target: ReviewTarget; preferred: ReviewRecord | undefined };

type TuiReview = ReviewCommand &
  ChosenTarget & {
    root: string;
    repository: string;
    provider: SessionCheckpointProvider;
    config: ResolvedReviewConfig;
    chatModel: string | undefined;
    chatThinkingLevel: ExtensionCommandContext["thinkingLevel"];
    preparing: (text: string | undefined) => void;
  };

type LoadedReviewModel = { model: DiffModel; revealFile: RevealFile };

const OTHER_SESSION_REVIEW =
  "That review belongs to another Pi session, whose checkpoints are not loaded. Open that session to resume it; branch review remains available here.";

async function presentHeadless(
  command: ReviewCommand,
  request: Exclude<ParsedReviewCommand, { ok: false }>,
): Promise<void> {
  const { services, ctx } = command;
  const cwd = ctx.cwd;
  const sessionId = currentSessionId(ctx);
  const ui = ctx.ui;
  const checkpoints = checkpointProvider(services.pi, ctx);
  const { presentHeadlessReview } = await loadHeadless();
  if (!command.isCurrent()) return;
  await presentHeadlessReview({
    request,
    cwd,
    sessionId,
    ui,
    dependencies: {
      store: services.store,
      runner: services.runner,
      loadConfig: services.readConfig,
      now: services.now,
      checkpointProvider: checkpoints,
      readTargetDiff: services.readTargetDiff,
      isCurrent: command.isCurrent,
    },
  });
}

async function chooseTuiTarget(
  command: ReviewCommand,
  request: Exclude<ParsedReviewCommand, { ok: false }>,
  provider: SessionCheckpointProvider,
  repository: string,
): Promise<ChosenTarget | undefined> {
  const { services, ctx, isCurrent } = command;
  if (request.action === "review") return { target: request.target, preferred: undefined };
  if (request.action === "pick") {
    const host = { cwd: ctx.cwd, sessionId: currentSessionId(ctx), ui: ctx.ui };
    const { chooseReviewTarget } = await loadTargetChoice();
    if (!isCurrent()) return undefined;
    const target = await chooseReviewTarget(host, provider, services.runner, isCurrent);
    return target && isCurrent() ? { target, preferred: undefined } : undefined;
  }
  const preferred = await pickReviewRecord(ctx.ui, services.store, repository);
  if (!isCurrent()) return undefined;
  if (!preferred) {
    ctx.ui.notify("No saved reviews are available for this repository.", "warning");
    return undefined;
  }
  return { target: preferred.target, preferred };
}

function preparingMessage(target: ReviewTarget): string {
  return target.kind === "pr"
    ? `Preparing pull request #${target.number}: fetching its diff and checking out a worktree…`
    : "Preparing review: reading the diff…";
}

function pullRequestModel(pullRequest: PullRequestReview): LoadedReviewModel {
  const hidden = hideSensitiveFiles(
    parseGitDiff(pullRequest.rawDiff, pullRequest.baseSha, pullRequest.headSha),
  );
  return { model: hidden.model, revealFile: hidden.reveal };
}

async function workingModel(review: TuiReview): Promise<LoadedReviewModel> {
  const { services, root, target, provider, isCurrent } = review;
  const model = await services.readTargetDiff(root, target, provider, services.runner, isCurrent);
  const revealFile = createRevealReader(
    services.dependencies.runner,
    root,
    target,
    provider,
    services.runner,
    isCurrent,
  );
  return { model, revealFile };
}

function availableChatModels(review: TuiReview): Promise<string[]> {
  return new Promise<string[]>((resolve) => {
    resolve(
      review.isCurrent()
        ? review.ctx.modelRegistry.getAvailable().map((entry) => `${entry.provider}/${entry.id}`)
        : [],
    );
  });
}

function reviewViewOptions(
  review: TuiReview,
  loaded: LoadedReviewModel,
  assessments: OpenReviewViewOptions["assessments"],
  record: ReviewRecord,
  endsAtWorkingTree: boolean,
  pullRequest: PullRequestReview | undefined,
): OpenReviewViewOptions {
  const { services, ctx, config, chatModel, chatThinkingLevel } = review;
  return {
    model: loaded.model,
    assessments,
    record,
    config,
    revealFile: loaded.revealFile,
    includesWorkingTree: endsAtWorkingTree,
    reviewRoot: pullRequest?.worktreePath ?? review.root,
    ...propertiesWhen(pullRequest, () => ({ pullRequest: pullRequest!.metadata })),
    ...propertiesWhen(chatModel, () => ({ chatModel })),
    ...propertiesWhen(chatThinkingLevel, () => ({ chatThinkingLevel })),
    listChatModels: () => availableChatModels(review),
    host: ctx.ui,
    store: services.store,
    styler: ctx.ui.theme,
    now: services.now,
    copyText: copyToClipboard,
  };
}

function attachLiveReload(
  review: TuiReview,
  viewOptions: OpenReviewViewOptions,
  viewOpen: () => boolean,
): void {
  const { services, root, target, provider, isCurrent } = review;
  viewOptions.reload = () =>
    services.readTargetDiff(
      root,
      target,
      provider,
      services.runner,
      () => isCurrent() && viewOpen(),
    );
  const scratch = scratchDirOf(currentSessionId(review.ctx));
  if (scratch !== undefined) {
    viewOptions.loadFindings = (paths) => readFindings(scratch, root, paths);
  }
}

async function readSessionBaseline(
  review: TuiReview,
): Promise<OpenReviewViewOptions["sessionBaseline"]> {
  const baseline = await review.provider.sessionBaseline?.();
  return baseline?.kind === "checkpoint"
    ? { kind: "checkpoint", label: baseline.label }
    : undefined;
}

async function showReviewView(
  review: TuiReview,
  viewOptions: OpenReviewViewOptions,
  closeView: () => void,
): Promise<ReviewViewResult | undefined> {
  try {
    return await review.services.showView(viewOptions);
  } finally {
    closeView();
  }
}

async function completeReview(
  review: TuiReview,
  result: ReviewViewResult | undefined,
  pullRequest: PullRequestReview | undefined,
): Promise<void> {
  const { target, services } = review;
  if (result && (target.kind === "session" || target.kind === "session-turn")) {
    review.provider.appendReviewState?.(result.record);
  }
  if (result?.action === "finish" && pullRequest) {
    await submitPullRequestReview(
      review.ctx,
      result,
      pullRequest,
      services.runner,
      services.dependencies.reviewDirectory,
    );
  }
}

async function showPreparedReview(
  review: TuiReview,
  pullRequest: PullRequestReview | undefined,
): Promise<void> {
  const { services, isCurrent, target } = review;
  const loaded = pullRequest ? pullRequestModel(pullRequest) : await workingModel(review);
  if (!isCurrent()) return;
  const endsAtWorkingTree = await includesWorkingTree(target, review.provider);
  if (!isCurrent()) return;
  const assessments = assessDiff(loaded.model, review.config);
  const record = await loadOrCreateRecord(
    services.store,
    review.repository,
    target,
    loaded.model,
    services.now,
    review.preferred,
  );
  if (!isCurrent()) return;
  review.preparing(undefined);
  let viewOpen = true;
  const viewOptions = reviewViewOptions(
    review,
    loaded,
    assessments,
    record,
    endsAtWorkingTree,
    pullRequest,
  );
  if (endsAtWorkingTree && !pullRequest) attachLiveReload(review, viewOptions, () => viewOpen);
  if (target.kind === "session") {
    const sessionBaseline = await readSessionBaseline(review);
    if (!isCurrent()) return;
    if (sessionBaseline) viewOptions.sessionBaseline = sessionBaseline;
  }
  const result = await showReviewView(review, viewOptions, () => {
    viewOpen = false;
  });
  if (!isCurrent()) return;
  await completeReview(review, result, pullRequest);
}

async function prepareAndShowReview(review: TuiReview): Promise<void> {
  const { services, target } = review;
  let pullRequest: PullRequestReview | undefined;
  try {
    review.preparing(preparingMessage(target));
    pullRequest =
      target.kind === "pr"
        ? await resolvePullRequestTarget(review.root, target, {
            runner: services.runner,
            ...propertiesWhen(!(services.dependencies.reviewDirectory === undefined), () => ({
              reviewDirectory: services.dependencies.reviewDirectory,
            })),
          })
        : undefined;
    if (!review.isCurrent()) return;
    await showPreparedReview(review, pullRequest);
  } finally {
    review.preparing(undefined);
    if (pullRequest) await disposePullRequestWorktree(pullRequest, services.runner);
  }
}

async function reviewInTui(
  command: ReviewCommand,
  request: Exclude<ParsedReviewCommand, { ok: false }>,
): Promise<void> {
  const { services, ctx, isCurrent } = command;
  const chatModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
  const chatThinkingLevel = ctx.thinkingLevel;
  await ctx.waitForIdle();
  if (!isCurrent()) return;
  const root = await repositoryRoot(ctx.cwd, services.runner);
  if (!isCurrent()) return;
  const repository = repoKey(root);
  const provider = checkpointProvider(services.pi, ctx);
  const chosen = await chooseTuiTarget(command, request, provider, repository);
  if (!chosen) return;
  const { target } = chosen;
  if (
    (target.kind === "session" || target.kind === "session-turn") &&
    target.sessionId !== currentSessionId(ctx)
  ) {
    ctx.ui.notify(OTHER_SESSION_REVIEW, "warning");
    return;
  }
  const config = await services.readConfig({ cwd: root });
  if (!isCurrent()) return;
  services.useConfig(config);
  const preparing = (text: string | undefined) => {
    if (!isCurrent()) return;
    ctx.ui.setWidget?.("review-preparing", text === undefined ? undefined : [text]);
  };
  await prepareAndShowReview({
    ...command,
    ...chosen,
    root,
    repository,
    provider,
    config,
    chatModel,
    chatThinkingLevel,
    preparing,
  });
}

async function runReviewCommand(command: ReviewCommand, args: string): Promise<void> {
  const { ctx, isCurrent } = command;
  const parsed = parseReviewCommand(args, currentSessionId(ctx));
  if (!parsed.ok) {
    ctx.ui.notify(safe(parsed.message), "warning");
    return;
  }
  if (ctx.mode !== "tui") {
    await presentHeadless(command, parsed);
    return;
  }
  try {
    await reviewInTui(command, parsed);
  } catch (error) {
    if (!isCurrent()) {
      if (error instanceof DiffLoadCancelledError) return;
      rethrowUnlessStaleContext(error);
      return;
    }
    ctx.ui.notify(
      safe(`Review failed: ${error instanceof Error ? error.message : String(error)}`),
      "error",
    );
  }
}

export function registerReviewExtension(
  pi: ExtensionAPI,
  dependencies: ReviewExtensionDependencies = {},
): void {
  let completionContext: CompletionContext | undefined;
  let activeConfig: ResolvedReviewConfig | undefined;
  const services: ReviewServices = {
    pi,
    dependencies,
    runner: dependencies.runner ?? defaultExecRunner,
    readTargetDiff: createTargetDiffReader(dependencies.runner),
    store: dependencies.store ?? createReviewStore(),
    readConfig: dependencies.loadConfig ?? loadReviewConfig,
    showView: dependencies.openView ?? openReviewView,
    now: dependencies.now ?? (() => new Date().toISOString()),
    useConfig: (config) => {
      activeConfig = config;
    },
  };
  const lifecycle = createLifecycleOwner<ExtensionCommandContext | CompletionContext>();

  pi.on("session_start", (_event, ctx) => {
    completionContext = ctx;
    lifecycle.replace(ctx);
  });
  pi.on("session_shutdown", () => {
    completionContext = undefined;
    lifecycle.invalidate();
    try {
      (dependencies.stopRecordCleanup ?? stopReviewRecordCleanup)();
    } catch {}
  });

  try {
    installToolDiffRendering({ config: () => activeConfig });
  } catch {}

  pi.registerCommand(REVIEW_ASSIST_COMMAND, {
    description: "Review session, branch, or pull request changes without model context",
    getArgumentCompletions: async (prefix) => {
      const lease = lifecycle.capture();
      const result = await argumentCompletions(
        prefix,
        completionContext,
        services.store,
        services.runner,
      );
      return lease && lifecycle.isCurrent(lease) ? result : null;
    },
    handler: async (args, ctx) => {
      const lease = lifecycle.capture() ?? lifecycle.replace(ctx);
      await runReviewCommand({ services, ctx, isCurrent: () => lifecycle.isCurrent(lease) }, args);
    },
  });
}

export default function review(pi: ExtensionAPI): void {
  registerReviewExtension(pi);
}
