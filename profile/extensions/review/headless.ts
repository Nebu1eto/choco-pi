import { rethrowUnlessStaleContext } from "../lib/lifecycle.ts";
import { sanitizeTerminalText } from "../lib/changes/terminal-text.ts";
import { DiffLoadCancelledError } from "../lib/changes/git/load-model.ts";
import { editorRendersMarkdown, markdownFailure } from "../lib/changes/markdown.ts";
import { loadReviewConfig } from "./core/config.ts";
import { defaultExecRunner, repositoryRoot } from "./core/git.ts";
import { renderHeadlessReviewMarkdown } from "./core/headless-markdown.ts";
import {
  createHeadlessReviewPresentation,
  renderHeadlessReview,
} from "./core/headless-presentation.ts";
import { assessDiff } from "./core/heuristics.ts";
import { createReviewStore, repoKey } from "./core/store.ts";
import type {
  DiffModel,
  ExecRunner,
  ReviewStore,
  ReviewTarget,
  SessionCheckpointProvider,
} from "./core/types.ts";
import { chooseReviewTarget } from "./ui/target-choice.ts";
import { pickReviewRecord, type TargetPickerHost } from "./ui/target-picker.ts";

const MAX_HEADLESS_NOTIFICATION_BYTES = 256 * 1024;
const NOTIFICATION_TRUNCATION = "\n…[notification truncated]";
const encoder = new TextEncoder();
const PULL_REQUESTS_UNAVAILABLE = "Pull request targets are unavailable: ";

type HeadlessReviewUi = TargetPickerHost & {
  notify(message: string, type?: "info" | "warning" | "error"): void;
  setWidget?(key: string, content: string[] | undefined): void;
};

export type HeadlessReviewRequest =
  | { action: "pick" }
  | { action: "resume" }
  | { action: "review"; target: ReviewTarget };

export function headlessSafeText(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      const crlf = line.endsWith("\r");
      const body = crlf ? line.slice(0, -1) : line;
      const safeLine = body
        .split("\t")
        .map((part) => sanitizeTerminalText(part))
        .join("\t");
      return crlf ? `${safeLine}\r` : safeLine;
    })
    .join("\n");
}

export type HeadlessReviewDependencies = {
  store?: ReviewStore;
  runner?: ExecRunner;
  loadConfig?: typeof loadReviewConfig;
  now?: () => string;
  checkpointProvider: SessionCheckpointProvider;
  readTargetDiff: (
    root: string,
    target: ReviewTarget,
    provider: SessionCheckpointProvider,
    runner: ExecRunner,
    isCurrent?: () => boolean,
  ) => Promise<DiffModel>;
  isCurrent: () => boolean;
  env?: Readonly<Partial<Record<string, string>>>;
};

export type PresentHeadlessReviewOptions = {
  request: HeadlessReviewRequest;
  cwd: string;
  sessionId: string;
  ui: HeadlessReviewUi;
  dependencies: HeadlessReviewDependencies;
};

function boundedNotification(message: string): string {
  if (encoder.encode(message).byteLength <= MAX_HEADLESS_NOTIFICATION_BYTES) return message;
  const contentLimit =
    MAX_HEADLESS_NOTIFICATION_BYTES - encoder.encode(NOTIFICATION_TRUNCATION).byteLength;
  let output = "";
  let used = 0;
  for (const character of message) {
    const size = encoder.encode(character).byteLength;
    if (used + size > contentLimit) break;
    output += character;
    used += size;
  }
  return `${output}${NOTIFICATION_TRUNCATION}`;
}

function guardedPickerHost(ui: HeadlessReviewUi, isCurrent: () => boolean): TargetPickerHost {
  return {
    select: async (title, options) => {
      if (!isCurrent()) return undefined;
      const selected = await ui.select(title, options);
      return isCurrent() ? selected : undefined;
    },
  };
}

type NoticeType = "info" | "warning" | "error";

type HeadlessRun = {
  options: PresentHeadlessReviewOptions;
  runner: ExecRunner;
  store: ReviewStore;
  provider: SessionCheckpointProvider;
  isCurrent: () => boolean;
  markdown: boolean;
};

const PULL_REQUEST_NEEDS_TUI = "Pull request review requires Pi's TUI in this phase.";

function headlessRun(options: PresentHeadlessReviewOptions): HeadlessRun {
  const { dependencies } = options;
  return {
    options,
    runner: dependencies.runner ?? defaultExecRunner,
    store: dependencies.store ?? createReviewStore(),
    provider: dependencies.checkpointProvider,
    isCurrent: dependencies.isCurrent,
    markdown: editorRendersMarkdown(dependencies.env ?? process.env),
  };
}

function formatFailure(run: HeadlessRun, prefix: string, detail: string): string {
  return run.markdown ? markdownFailure(prefix.trimEnd(), detail) : `${prefix}${detail}`;
}

function pickerNotice(run: HeadlessRun, message: string): string {
  if (!message.startsWith(PULL_REQUESTS_UNAVAILABLE)) return message;
  return formatFailure(
    run,
    PULL_REQUESTS_UNAVAILABLE,
    message.slice(PULL_REQUESTS_UNAVAILABLE.length),
  );
}

function notifyHeadless(run: HeadlessRun, message: string, type: NoticeType): void {
  const safe = run.markdown ? message : headlessSafeText(message);
  if (run.isCurrent()) run.options.ui.notify(boundedNotification(safe), type);
}

async function pickTarget(run: HeadlessRun): Promise<ReviewTarget | undefined> {
  const { options, isCurrent } = run;
  const deferredNotifications: Array<{ message: string; type: NoticeType }> = [];
  let pickerOpened = false;
  const target = await chooseReviewTarget(
    {
      cwd: options.cwd,
      sessionId: options.sessionId,
      ui: {
        notify: (message, type = "info") => deferredNotifications.push({ message, type }),
        select: async (title, choices) => {
          pickerOpened = true;
          if (!isCurrent()) return undefined;
          const selected = await options.ui.select(title, choices);
          return isCurrent() ? selected : undefined;
        },
      },
    },
    run.provider,
    run.runner,
    isCurrent,
  );
  if (!isCurrent()) return undefined;
  for (const deferred of deferredNotifications) {
    notifyHeadless(run, pickerNotice(run, deferred.message), deferred.type);
  }
  if (!target && pickerOpened)
    notifyHeadless(run, "Review target selection was cancelled.", "info");
  return target;
}

async function resumeTarget(
  run: HeadlessRun,
  repository: string,
): Promise<ReviewTarget | undefined> {
  const host = guardedPickerHost(run.options.ui, run.isCurrent);
  const preferred = await pickReviewRecord(host, run.store, repository);
  if (!run.isCurrent()) return undefined;
  if (!preferred) {
    notifyHeadless(run, "No saved review was selected.", "info");
    return undefined;
  }
  return preferred.target;
}

async function resolveTarget(
  run: HeadlessRun,
  repository: string,
): Promise<ReviewTarget | undefined> {
  const { request } = run.options;
  if (request.action === "pick") return pickTarget(run);
  if (request.action === "resume") return resumeTarget(run, repository);
  return request.target;
}

function targetRefusal(target: ReviewTarget, sessionId: string): string | undefined {
  if (target.kind === "pr") return PULL_REQUEST_NEEDS_TUI;
  if (
    (target.kind === "session" || target.kind === "session-turn") &&
    target.sessionId !== sessionId
  )
    return "That review belongs to another Pi session, whose checkpoints are not loaded. Open that session to resume it; branch review remains available here.";
  return undefined;
}

async function presentTarget(
  run: HeadlessRun,
  root: string,
  repository: string,
  target: ReviewTarget,
): Promise<void> {
  const { dependencies, ui } = run.options;
  const readConfig = dependencies.loadConfig ?? loadReviewConfig;
  const config = await readConfig({ cwd: root });
  if (!run.isCurrent()) return;
  const model = await dependencies.readTargetDiff(
    root,
    target,
    run.provider,
    run.runner,
    run.isCurrent,
  );
  if (!run.isCurrent()) return;
  const assessments = assessDiff(model, config);
  const savedReviews = await run.store.list(repository);
  if (!run.isCurrent()) return;
  const presentation = createHeadlessReviewPresentation({
    target,
    model,
    assessments,
    savedReviews,
    format: run.markdown ? "markdown" : "plain",
  });
  if (!run.markdown) {
    notifyHeadless(run, renderHeadlessReview(presentation).join("\n"), "info");
  } else if (run.isCurrent()) {
    ui.notify(boundedNotification(renderHeadlessReviewMarkdown(presentation)), "info");
  }
}

async function reviewHeadlessly(run: HeadlessRun): Promise<void> {
  const { request, cwd, sessionId } = run.options;
  if (request.action === "review" && request.target.kind === "pr") {
    notifyHeadless(run, PULL_REQUEST_NEEDS_TUI, "warning");
    return;
  }
  const root = await repositoryRoot(cwd, run.runner);
  if (!run.isCurrent()) return;
  const repository = repoKey(root);
  const target = await resolveTarget(run, repository);
  if (!target) return;
  const refusal = targetRefusal(target, sessionId);
  if (refusal) {
    notifyHeadless(run, refusal, "warning");
    return;
  }
  await presentTarget(run, root, repository, target);
}

export async function presentHeadlessReview(options: PresentHeadlessReviewOptions): Promise<void> {
  const run = headlessRun(options);
  try {
    await reviewHeadlessly(run);
  } catch (error) {
    if (!run.isCurrent()) {
      if (error instanceof DiffLoadCancelledError) return;
      rethrowUnlessStaleContext(error);
      return;
    }
    const detail = error instanceof Error ? error.message : String(error);
    notifyHeadless(run, formatFailure(run, "Review failed: ", detail), "error");
  }
}
