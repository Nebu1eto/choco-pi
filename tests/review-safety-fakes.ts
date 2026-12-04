import assert from "node:assert/strict";
import type { RuntimeValue } from "../profile/extensions/lib/runtime-values.ts";
import { Theme, type ThemeColor } from "@earendil-works/pi-coding-agent";
import { visibleWidth, type Component } from "@earendil-works/pi-tui";
import { computeHunkId } from "../profile/extensions/lib/changes/patch.ts";
import type { ReviewChat, ReviewChatOptions } from "../profile/extensions/review/core/ask.ts";
import type { DiffAssessment } from "../profile/extensions/review/core/heuristics.ts";
import type { PullRequestMetadata } from "../profile/extensions/review/core/pr.ts";
import type {
  DiffFile,
  DiffHunk,
  DiffLine,
  DiffModel,
  ResolvedReviewConfig,
  ReviewRecord,
} from "../profile/extensions/review/core/types.ts";
import type { SpawnEditor } from "../profile/extensions/review/core/editor-launch.ts";
import {
  openReviewView,
  type OpenReviewViewOptions,
  type RevealFile,
  type ReviewViewHost,
  type ReviewViewResult,
} from "../profile/extensions/review/ui/review-view.ts";
import { unavailableZentuiLoader } from "./zentui-build.ts";
import { makeTerminal, makeTui } from "./helpers/host-fixtures.ts";
import { mountingCustom } from "./test-fixtures.ts";

export function settle<T>(work: () => T): Promise<T> {
  return new Promise((resolve) => {
    resolve(work());
  });
}

export const NOW = "2026-03-03T02:00:00.000Z";

export const CONFIG: ResolvedReviewConfig = {
  editor: { command: ["true"], mode: "gui" },
  highlight: { enabled: false, maxFileBytes: 512_000, maxDiffLines: 20_000 },
  heuristics: { riskPatterns: [], collapsePatterns: [] },
};

type ThemeArguments = ConstructorParameters<typeof Theme>;

const PLAIN_FOREGROUND: ThemeArguments[0] = {
  accent: "",
  border: "",
  borderAccent: "",
  borderMuted: "",
  success: "",
  error: "",
  warning: "",
  muted: "",
  dim: "",
  text: "",
  thinkingText: "",
  scrollbarTrack: "",
  scrollbarThumb: "",
  searchMatchText: "",
  userMessageText: "",
  customMessageText: "",
  customMessageLabel: "",
  toolTitle: "",
  toolOutput: "",
  mdHeading: "",
  mdLink: "",
  mdLinkUrl: "",
  mdCode: "",
  mdCodeBlock: "",
  mdCodeBlockBorder: "",
  mdQuote: "",
  mdQuoteBorder: "",
  mdHr: "",
  mdListBullet: "",
  toolDiffAdded: "",
  toolDiffRemoved: "",
  toolDiffContext: "",
  syntaxComment: "",
  syntaxKeyword: "",
  syntaxFunction: "",
  syntaxVariable: "",
  syntaxString: "",
  syntaxNumber: "",
  syntaxType: "",
  syntaxOperator: "",
  syntaxPunctuation: "",
  thinkingOff: "",
  thinkingMinimal: "",
  thinkingLow: "",
  thinkingMedium: "",
  thinkingHigh: "",
  thinkingXhigh: "",
  thinkingMax: "",
  bashMode: "",
};

const PLAIN_BACKGROUND: ThemeArguments[1] = {
  selectedBg: "",
  searchMatchBg: "",
  userMessageBg: "",
  customMessageBg: "",
  toolPendingBg: "",
  toolSuccessBg: "",
  toolErrorBg: "",
};

const unstyled = (text: string): string => text;

export class StubTheme extends Theme {
  readonly #paint: (text: string) => string;
  readonly #embolden: (text: string) => string;

  constructor(
    paint: (text: string) => string = unstyled,
    embolden: (text: string) => string = paint,
  ) {
    super(PLAIN_FOREGROUND, PLAIN_BACKGROUND, "truecolor");
    this.#paint = paint;
    this.#embolden = embolden;
  }

  override fg(_color: ThemeColor, text: string): string {
    return this.#paint(text);
  }

  override bold(text: string): string {
    return this.#embolden(text);
  }

  override inverse(text: string): string {
    return text;
  }
}

export const PLAIN_THEME: Theme = new StubTheme();

export function textHunk(path: string, lines: DiffLine[], section = ""): DiffHunk {
  const header = `@@ -1,${lines.filter((line) => line.kind !== "add").length} +1,${lines.filter((line) => line.kind !== "del").length} @@${section ? ` ${section}` : ""}`;
  return {
    id: computeHunkId(path, header, lines),
    header,
    oldStart: 1,
    oldLines: lines.filter((line) => line.kind !== "add").length,
    newStart: 1,
    newLines: lines.filter((line) => line.kind !== "del").length,
    lines,
  };
}

export function changedFile(
  path: string,
  removed: string,
  added: string,
  oldPath?: string,
): DiffFile {
  const file: DiffFile = {
    path,
    kind: oldPath === undefined ? "modified" : "renamed",
    additions: 1,
    deletions: 1,
    hunks: [
      textHunk(path, [
        { kind: "del", oldLine: 1, text: removed },
        { kind: "add", newLine: 1, text: added },
      ]),
    ],
  };
  if (oldPath !== undefined) file.oldPath = oldPath;
  return file;
}

export function flatAssessment(model: DiffModel): DiffAssessment {
  return {
    files: model.files.map((file) => ({
      path: file.path,
      riskScore: 0,
      reasons: [],
      collapsed: false,
    })),
    hunks: model.files.flatMap((file) =>
      file.hunks.map((hunk) => ({ hunkId: hunk.id, collapsed: false })),
    ),
    reviewOrder: model.files.map((file) => file.path),
  };
}

export function baseRecord(model: DiffModel, overrides: Partial<ReviewRecord> = {}): ReviewRecord {
  return {
    version: 1,
    repoKey: "repo-key",
    target: { kind: "branch", base: "main" },
    baseSha: model.baseSha,
    headSha: model.headSha,
    cursor: { reviewedHunkIds: [], lastHeadSha: model.headSha },
    comments: [],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

export type Mounted = {
  component: Component;
  notifications: string[];
  selects: string[][];
  editorTexts: string[];
  savedRecords: ReviewRecord[];
  result: Promise<ReviewViewResult | undefined>;
  closed: Promise<RuntimeValue>;
  render: (width: number) => readonly string[];
  press: (...keys: string[]) => Promise<void>;
};

export type MountOptions = {
  model: DiffModel;
  record?: ReviewRecord;
  assessments?: DiffAssessment;
  revealFile?: RevealFile;
  pullRequest?: PullRequestMetadata;
  createReviewChat?: (options: ReviewChatOptions) => ReviewChat;
  spawnEditor?: SpawnEditor;
  theme?: Theme;
  rows?: number;
};

type MountRecorders = Pick<Mounted, "notifications" | "selects" | "editorTexts" | "savedRecords">;

function settledSignal() {
  let finish: ((value: RuntimeValue) => void) | undefined;
  const settled = new Promise<RuntimeValue>((resolve) => {
    finish = resolve;
  });
  return {
    settled,
    finish: (value: RuntimeValue) => {
      finish?.(value);
    },
  };
}

function recordingHost(
  showView: ReturnType<typeof mountingCustom>,
  recorders: MountRecorders,
  finish: (value: RuntimeValue) => void,
): ReviewViewHost {
  return {
    custom: (factory, customOptions) =>
      showView(factory, customOptions).then((result) => {
        finish(result);
        return result;
      }),
    input: () => Promise.resolve(undefined),
    notify: (message) => recorders.notifications.push(message),
    select: (_title, choices) => {
      recorders.selects.push(choices);
      return Promise.resolve(undefined);
    },
    setEditorText: (text) => recorders.editorTexts.push(text),
  };
}

function reviewViewOptions(
  options: MountOptions,
  host: ReviewViewHost,
  savedRecords: ReviewRecord[],
): OpenReviewViewOptions {
  const model = options.model;
  const viewOptions: OpenReviewViewOptions = {
    host,
    store: {
      load: () => Promise.resolve(undefined),
      list: () => Promise.resolve([]),
      save: (record) => {
        savedRecords.push(structuredClone(record));
        return Promise.resolve();
      },
    },
    styler: { fg: (_color, text) => text, inverse: (text) => text },
    model,
    assessments: options.assessments ?? flatAssessment(model),
    record: options.record ?? baseRecord(model),
    config: CONFIG,
    reviewRoot: "/repo",
    now: () => NOW,
    zentuiLoader: unavailableZentuiLoader,
  };
  if (options.revealFile) viewOptions.revealFile = options.revealFile;
  if (options.pullRequest) viewOptions.pullRequest = options.pullRequest;
  if (options.createReviewChat) viewOptions.createReviewChat = options.createReviewChat;
  if (options.spawnEditor) viewOptions.spawnEditor = options.spawnEditor;
  return viewOptions;
}

interface MountedComponentSlot {
  component?: Component;
}

export async function mount(options: MountOptions): Promise<Mounted> {
  const mountedView: MountedComponentSlot = {};
  const { settled, finish } = settledSignal();
  let ready!: () => void;
  const isReady = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const recorders: MountRecorders = {
    notifications: [],
    selects: [],
    editorTexts: [],
    savedRecords: [],
  };
  const showView = mountingCustom({
    tui: makeTui(makeTerminal({ rows: options.rows ?? 30 })),
    theme: options.theme ?? PLAIN_THEME,
    drive: (mountedComponent) => {
      mountedView.component = mountedComponent;
      ready();
    },
  });
  const host = recordingHost(showView, recorders, finish);
  const result = openReviewView(reviewViewOptions(options, host, recorders.savedRecords));
  await isReady;
  const component = mountedView.component;
  assert.ok(component?.handleInput !== undefined);
  return {
    component,
    ...recorders,
    result,
    closed: settled,
    render: (width) => component?.render(width) ?? [],
    press: async (...keys) => {
      for (const key of keys) {
        component?.handleInput?.(key);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },
  };
}

export const NASTY = "a\u001b[31mred\u001b]52;c;SGVsbG8=\u0007b\rc\nd\u009be\u202ef";

function isUnsafe(codePoint: number): boolean {
  return (
    codePoint < 0x20 ||
    (codePoint >= 0x7f && codePoint <= 0x9f) ||
    codePoint === 0x061c ||
    codePoint === 0x200e ||
    codePoint === 0x200f ||
    (codePoint >= 0x202a && codePoint <= 0x202e) ||
    (codePoint >= 0x2066 && codePoint <= 0x2069)
  );
}

const OWN_ESCAPES = [
  new RegExp(String.raw`\u001b\[[0-9;]*m`, "g"),
  new RegExp(String.raw`\u001b_pi:\/?fc\u0007`, "g"),
  new RegExp(String.raw`\u001b_pi:c\u0007`, "g"),
  new RegExp(String.raw`\u001b\]8;;[^\u001b\u0007]*\u001b\\`, "g"),
];

export function rawControls(lines: readonly string[]): number {
  let count = 0;
  for (const line of lines) {
    let rest = line;
    for (const pattern of OWN_ESCAPES) rest = rest.replace(pattern, "");
    for (const character of rest) if (isUnsafe(character.codePointAt(0) ?? 0)) count += 1;
  }
  return count;
}

export function rawControlsExceptNewlines(text: string): number {
  let count = 0;
  for (const character of text) {
    if (character !== "\n" && isUnsafe(character.codePointAt(0) ?? 0)) count += 1;
  }
  return count;
}

export function showsGlyphs(text: string): boolean {
  return text.includes("␛[31mred␛]52;c;SGVsbG8=␇b␍c") && text.includes("d\uFFFDe\uFFFDf");
}

export function overWidth(lines: readonly string[], width: number): number {
  return lines.filter((line) => visibleWidth(line) > width).length;
}
