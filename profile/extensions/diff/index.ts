import { lstat } from "node:fs/promises";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { copyToClipboard, getAgentDir } from "@earendil-works/pi-coding-agent";
import { createSystemClock } from "../lib/changes/git/clock.ts";
import { resolveDefaultBranchBase } from "../lib/changes/git/default-base.ts";
import { createGitExecRunner, createPinnedGitRunner } from "../lib/changes/git/exec.ts";
import { DEFAULT_DIFF_LIMITS } from "../lib/changes/git/limits.ts";
import { createDiffStore } from "../lib/changes/git/store.ts";
import { SCRATCH_DIR_ENV, scratchDirForSession } from "../lib/scratch-path.ts";
import { sessionBaselineOf, turnCheckpointsOf } from "./core/checkpoints.ts";
import { readRecords } from "../lib/changes/findings.ts";
import { reviewRecordsDirectory } from "../lib/changes/review-records.ts";
import { createCommentReader } from "../lib/changes/review-comments.ts";
import { loadZentuiHeaderBox } from "../lib/changes/view/header-box.ts";
import { probeTui } from "./host/probe.ts";
import { registerDiffPane } from "./ui/controller.ts";
import { notesFilePath } from "../lib/changes/notes.ts";
import { fileSystemPrefsIo } from "./ui/prefs.ts";
import {
  DEFAULT_DIFF_PANE_DEFAULT,
  DEFAULT_DIFF_PANE_WRAP,
  DIFF_PANE_DEFAULT_KEY,
  DIFF_PANE_WRAP_KEY,
  onAgentPreferenceChange,
  parseDiffPaneDefault,
  parseDiffPaneWrap,
  readAgentPreferencesAsync,
  writeAgentPreferenceIfChanged,
} from "../lib/agent-preferences.ts";

function scratchDir(ctx: ExtensionContext): string | undefined {
  const inherited = process.env[SCRATCH_DIR_ENV];
  if (inherited) return inherited;
  const sessionId = ctx.sessionManager.getSessionId();
  return sessionId ? scratchDirForSession(sessionId) : undefined;
}

export default function diffPaneExtension(pi: ExtensionAPI): void {
  const clock = createSystemClock();
  registerDiffPane(pi, {
    createStore: (cwd, checkpoints, source) => createDiffStore({ cwd, clock, checkpoints, source }),
    clock,
    prefsIo: fileSystemPrefsIo,
    agentDir: getAgentDir,
    readDefaultStatus: async () => {
      try {
        return (await readAgentPreferencesAsync(getAgentDir())).diffPaneDefault;
      } catch {
        return DEFAULT_DIFF_PANE_DEFAULT;
      }
    },
    writeDefaultStatus: async (status) => {
      await writeAgentPreferenceIfChanged(DIFF_PANE_DEFAULT_KEY, status, getAgentDir());
    },
    onDefaultStatusChange: (listener) =>
      onAgentPreferenceChange((change) => {
        if (change.key !== DIFF_PANE_DEFAULT_KEY) return;
        const parsed = parseDiffPaneDefault(change.value);
        if (parsed !== undefined) listener(parsed);
      }),
    readWrapMode: async () => {
      try {
        return (await readAgentPreferencesAsync(getAgentDir())).diffPaneWrap;
      } catch {
        return DEFAULT_DIFF_PANE_WRAP;
      }
    },
    writeWrapMode: async (mode) => {
      await writeAgentPreferenceIfChanged(DIFF_PANE_WRAP_KEY, mode, getAgentDir());
    },
    onWrapModeChange: (listener) =>
      onAgentPreferenceChange((change) => {
        if (change.key !== DIFF_PANE_WRAP_KEY) return;
        const parsed = parseDiffPaneWrap(change.value);
        if (parsed !== undefined) listener(parsed);
      }),
    probe: probeTui,
    copyText: copyToClipboard,
    styler: (ctx) => ctx.ui.theme,
    listTurns: (ctx) => turnCheckpointsOf(ctx.sessionManager.getBranch()),
    sessionBaseline: (ctx) => sessionBaselineOf(ctx.sessionManager.getEntries()),
    defaultBranchBase: async (cwd) => {
      const git = createPinnedGitRunner(
        createGitExecRunner(DEFAULT_DIFF_LIMITS),
        clock,
        DEFAULT_DIFF_LIMITS,
      );
      try {
        return await resolveDefaultBranchBase(git.run, cwd);
      } finally {
        git.cancelAll();
      }
    },
    scratchDir,
    readRecords,
    readComments: createCommentReader(() => reviewRecordsDirectory(getAgentDir())),
    headerBox: (ctx) => loadZentuiHeaderBox(() => ctx.ui.theme),
    fileChangedAt: async (path) => {
      try {
        return (await lstat(path)).mtimeMs;
      } catch {
        return null;
      }
    },
    notesFile: (ctx) => {
      const scratch = scratchDir(ctx);
      const sessionId = ctx.sessionManager.getSessionId();
      return scratch && sessionId ? notesFilePath(scratch, sessionId) : undefined;
    },
    notesIo: fileSystemPrefsIo,
  });
}
