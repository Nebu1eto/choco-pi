import crypto from "node:crypto";
import { registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import type {
  AgentEndEvent,
  BeforeAgentStartEvent,
  CustomToolCallEvent,
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  InputEvent,
  ModelSelectEvent,
  SessionCompactEvent,
  SessionShutdownEvent,
  SessionStartEvent,
  ToolCallEvent,
  ToolExecutionEndEvent,
  ToolResultEvent,
  SessionBeforeCompactEvent,
} from "@earendil-works/pi-coding-agent";
import {
  createScratchWarner,
  loadScratchGrants,
  scratchDirFor,
  scratchDestinations,
} from "@choco-pi/shared/scratch-path";
import { isRuntimeRecord, type RuntimeValue } from "@choco-pi/shared/runtime-values";
import { isStaleContextError, rethrowUnlessStaleContext } from "@choco-pi/shared/lifecycle";
import { readStopState } from "@choco-pi/shared/stop-control";
import { loadHookSources } from "./config.ts";
import {
  askHookTrust,
  canonicalPath,
  foreignHookFiles,
  type HookTrust,
  rememberSessionTrust,
  resolveHookTrust,
  resolveSubagentTrust,
  saveProjectTrust,
  skippedHooksNotice,
  startedWithoutApproval,
  type TrustRequest,
  trustRevoked,
} from "./project-trust.ts";
import { SkillGate } from "./skill-gate.ts";
import { NavigationHint } from "./navigation-hint.ts";
import { createPiHookBackends } from "./backends.ts";
import { HookEngine } from "./engine.ts";
import { PROJECT_DIR_FIELD, sessionEndBudget } from "./executor.ts";
import { hookOutputDirectory, limitHookResult } from "./output-limits.ts";
import {
  isOnlyRootSession,
  isSubagentSession,
  registerRootSession,
  registerSubagentSession,
  resolveSubagentIdentity,
  rootSession,
  type SubagentIdentity,
  unregisterSubagentSession,
} from "./session-identity.ts";
import type {
  HookEventName,
  HookInput,
  HookSource,
  JsonObject,
  MergedHookResult,
} from "./types.ts";
import { type HookDispatch, registerSupplementalEvents } from "./supplemental-events.ts";
import { createHookWatchers, type HookWatchers } from "./watchers.ts";
import { applyHookEnvironment, hookEnvironmentFile, removeHookEnvironment } from "./environment.ts";
import { registerClaudeTaskTools } from "./tasks.ts";
import { offerWorktree, withdrawSessionWorktrees, withdrawWorktree } from "./worktree-handover.ts";
import { isStringValue } from "./validation.ts";
import { toJsonObject } from "./json-boundary.ts";
import {
  type AwaitedEventBus,
  claudeToolName,
  configuredHookRows,
  createHookWorktree,
  endReason,
  haltsProcessing,
  hookEffort,
  hookFeedback,
  hooksMessage,
  isBackgroundAdoptionEntry,
  isBackgroundAdoptionRequest,
  isWorktreeRemovalRequest,
  modelSwitchUsage,
  PROMPT_CACHE_TTL_SECONDS,
  refreshesHookEnvironment,
  repoRootRequest,
  resumeCost,
  sessionEndHandlers,
  sourceForStart,
  stopFailureType,
  stopHookBlockCap,
  subagentInputFields,
  textContent,
  textOf,
  textPart,
  toolResultHookInput,
  toolResultReplacement,
  updatedToolOutputText,
  USER_STDERR_EVENTS,
  warnBlockedReason,
} from "./extension-helpers.ts";

const MAX_PENDING_SCRATCH_WARNINGS = 256;
const TURN_EVENTS = new Set<HookEventName>([
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PostToolBatch",
  "MessageDisplay",
  "SubagentStart",
  "SubagentStop",
  "Stop",
  "WorktreeCreate",
]);
const UNDECIDED: HookTrust = { state: "undecided", reason: "no trust decision" };
const MODEL_SWITCH_SOURCES = { set: "command", cycle: "picker", restore: "resume" } as const;

type SupplementalEvents = ReturnType<typeof registerSupplementalEvents>;
type AssistantMessage = Extract<AgentEndEvent["messages"][number], { role: "assistant" }>;
type PromptExpansion = { handled: true } | { handled: false; context: string };

type RefreshRequest = TrustRequest &
  Pick<ExtensionContext, "hasUI" | "ui"> & { asks: boolean; isCurrent: () => boolean };

interface StopCycle {
  generation: number;
  taskGeneration: number;
  stopRoot: string;
  ctx: ExtensionContext;
}

function notify(ctx: ExtensionContext, messages: string[]): void {
  if (ctx.hasUI) for (const message of messages) ctx.ui.notify(message, "warning");
}

function replaceToolInput(target: ToolCallEvent["input"], replacement: JsonObject): void {
  for (const key of Object.keys(target)) Reflect.deleteProperty(target, key);
  Object.assign(target, replacement);
}

async function settledBefore(work: Promise<unknown>, deadline: number): Promise<void> {
  let budget: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    work,
    new Promise<void>((resolve) => {
      budget = setTimeout(resolve, Math.max(0, deadline - Date.now()));
    }),
  ]);
  clearTimeout(budget);
}

type RootSessionView = Parameters<typeof registerRootSession>[1];

interface RootSessionReaders {
  transcriptPath: () => string;
  projectDir: () => string;
  envFile: () => string;
  projectTrust: () => HookTrust["state"];
  worktrees: Set<string>;
  backgroundTasks: RootSessionView["backgroundTasks"];
}

function liveRootSession(readers: RootSessionReaders): RootSessionView {
  return {
    get transcriptPath() {
      return readers.transcriptPath();
    },
    get projectDir() {
      return readers.projectDir();
    },
    get envFile() {
      return readers.envFile();
    },
    get projectTrust() {
      return readers.projectTrust();
    },
    worktrees: readers.worktrees,
    backgroundTasks: readers.backgroundTasks,
  };
}

export function registerHookFlags(pi: ExtensionAPI): void {
  pi.registerFlag("init-only", { description: "Run Setup hooks and exit", type: "boolean" });
  pi.registerFlag("init", { description: "Run Setup hooks before print mode", type: "boolean" });
  pi.registerFlag("maintenance", {
    description: "Run maintenance Setup hooks before print mode",
    type: "boolean",
  });
}

export class HooksRuntime {
  private readonly pi: ExtensionAPI;
  private engine = new HookEngine([]);
  private readonly retiredEngines = new Set<HookEngine>();
  private projectTrust = UNDECIDED;
  private projectHookFiles: string[] = [];
  private trustKey = "";
  private hookRefresh: Promise<void> = Promise.resolve();
  private lastTrustNotice: string | undefined;
  private readonly worktrees = new Set<string>();
  private readonly ownedWorktrees = new Set<string>();
  private sessionId: string = crypto.randomUUID();
  private identity: SubagentIdentity | undefined;
  private unregisterRoot: (() => void) | undefined;
  private projectDir = "";
  private promptId: string | undefined;
  private transcriptPath = "";
  private stopHookActive = false;
  private stopHookBlocks = 0;
  private stopTaskGeneration = 0;
  private stopNoticeEpoch: number | undefined;
  private watchers: HookWatchers | undefined;
  private currentSources: HookSource[] = [];
  private envFile = hookEnvironmentFile(this.sessionId);
  private lastCwd = "";
  private lifecycleGeneration = 0;
  private unregisterResourceCleanup: (() => void) | undefined;
  private readonly preToolContext = new Map<string, string[]>();
  private readonly toolStarts = new Map<string, number>();
  private readonly injectedSubagentContext = new Set<string>();
  private scratchGrants: Promise<string[]> | undefined;
  private readonly scratchWarner = createScratchWarner({
    grants: () => (this.scratchGrants ??= loadScratchGrants()),
  });
  private readonly pendingScratchWarnings = new Map<string, string[]>();
  private readonly skillGate = new SkillGate();
  private readonly navigationHint = new NavigationHint();
  private readonly pendingSkillWarnings = new Map<string, string[]>();
  private readonly supplemental: SupplementalEvents;
  private readonly removeDirectoryAddedListener: () => void;
  private readonly removeWorktreeListener: () => void;
  private externalProducersDisposed = false;

  private readonly dispatch: HookDispatch = async (
    event,
    ctx,
    extra = {},
    signal = TURN_EVENTS.has(event) ? ctx.signal : undefined,
  ) => {
    const hookInput = this.hookInput(event, ctx, extra);
    const mode = ctx.mode;
    const hasUI = ctx.hasUI;
    const ui = ctx.ui;
    const outputDirectory = hookOutputDirectory(this.sessionId);
    this.dropRevokedProjectHooks(hookInput.cwd);
    const result: MergedHookResult = await limitHookResult(
      await this.engine.run(hookInput, signal),
      outputDirectory,
    );
    if (mode === "tui")
      for (const sequence of result.terminalSequences) process.stdout.write(sequence);
    if (hasUI && USER_STDERR_EVENTS.has(event))
      for (const stderr of result.exitTwoStderr)
        ui.notify(`${event} hook error: ${stderr}`, "warning");
    if (refreshesHookEnvironment(event)) applyHookEnvironment(this.envFile);
    return result;
  };

  constructor(pi: ExtensionAPI) {
    this.pi = pi;
    this.supplemental = registerSupplementalEvents(pi, this.dispatch, {
      isSubagentSession: () => this.identity !== undefined,
    });
    registerClaudeTaskTools(pi, this.dispatch);
    this.registerCommands();
    const awaitedEvents: AwaitedEventBus = pi.events;
    this.removeDirectoryAddedListener = awaitedEvents.on(
      "choco-pi-hooks:register-repo-root",
      (payload) => this.onRegisterRepoRoot(payload),
    );
    this.removeWorktreeListener = awaitedEvents.on("subagents:worktree-remove", (payload) =>
      this.onWorktreeRemove(payload),
    );
  }

  register(): void {
    const pi = this.pi;
    pi.on("session_start", (event, ctx) => this.onSessionStart(event, ctx));
    pi.on("input", (event, ctx) => this.onInput(event, ctx));
    pi.on("tool_call", (event: ToolCallEvent, ctx) => this.onToolCall(event, ctx));
    pi.on("tool_result", (event: ToolResultEvent, ctx) => this.onToolResult(event, ctx));
    pi.on("tool_execution_end", (event) => {
      this.onToolExecutionEnd(event);
    });
    pi.on("session_before_compact", (event, ctx) => this.onSessionBeforeCompact(event, ctx));
    pi.on("session_compact", (event, ctx) => this.onSessionCompact(event, ctx));
    pi.on("before_agent_start", (event, ctx) => this.onBeforeAgentStart(event, ctx));
    pi.on("model_select", (event, ctx) => this.onModelSelect(event, ctx));
    pi.on("agent_end", (event, ctx) => this.onAgentEnd(event, ctx));
    pi.on("session_shutdown", (event, ctx) => this.onSessionShutdown(event, ctx));
  }

  private applyHookSources(cwd: string): void {
    const projectTrusted = this.projectTrust.state === "trusted";
    const retired = this.engine;
    this.currentSources = loadHookSources({ cwd, projectTrusted }).sources;
    this.engine = new HookEngine(this.currentSources, createPiHookBackends(this.pi));
    this.watchers?.replaceSources(this.currentSources);
    this.retiredEngines.add(retired);
    void retired.waitForBackground().then(() => this.retiredEngines.delete(retired));
  }

  private dropRevokedProjectHooks(cwd: string): void {
    if (this.projectTrust.state !== "trusted") return;
    const root = this.identity && rootSession(this.identity.rootSessionId);
    const revoked = this.liveTrust() === "untrusted" || root?.projectTrust === "untrusted";
    if (!revoked) return;
    this.projectTrust = { state: "untrusted", reason: "declined in this process" };
    this.applyHookSources(cwd);
  }

  private liveTrust(): HookTrust["state"] {
    const { state, scope = { directories: [this.trustKey] } } = this.projectTrust;
    return state === "trusted" && trustRevoked(scope) ? "untrusted" : state;
  }

  private resolveTrust(request: TrustRequest): Promise<HookTrust> {
    if (this.identity)
      return resolveSubagentTrust(rootSession(this.identity.rootSessionId), request.cwd);
    if (isSubagentSession(this.sessionId))
      return Promise.resolve({ state: "untrusted", reason: "no main session" });
    return resolveHookTrust(request);
  }

  private refreshHooks(ctx: ExtensionContext, startReason?: string): Promise<void> {
    const generation = this.lifecycleGeneration;
    const { cwd, mode, hasUI, ui } = ctx;
    const request: RefreshRequest = {
      cwd,
      hasUI,
      ui,
      hostTrusted: ctx.isProjectTrusted(),
      asks: mode === "tui" && startReason !== undefined,
      isCurrent: () => generation === this.lifecycleGeneration,
    };
    const refresh = this.hookRefresh.then(() => this.runHookRefresh(request));
    this.hookRefresh = refresh.catch(() => undefined);
    return refresh;
  }

  private async runHookRefresh(request: RefreshRequest): Promise<void> {
    const { cwd, hasUI, ui, asks, isCurrent } = request;
    if (!isCurrent()) return;
    const { disabled, projectFiles } = loadHookSources({ cwd, projectTrusted: false });
    const files = disabled ? [] : await foreignHookFiles(cwd, projectFiles);
    const trustKey = await canonicalPath(cwd);
    let trust = await this.resolveTrust(request);
    if (!isCurrent()) return;
    if (asks && trust.state === "undecided" && files.length > 0) {
      const answer = await this.askForTrust(ui, cwd, files, isCurrent);
      if (!answer) return;
      trust = answer;
    }
    this.trustKey = trustKey;
    this.projectTrust = trust;
    this.projectHookFiles = files;
    this.applyHookSources(cwd);
    if (trust.state === "trusted" || !files.length || isSubagentSession(this.sessionId)) return;
    const notice = skippedHooksNotice(files, trust.reason);
    if (notice === this.lastTrustNotice) return;
    this.lastTrustNotice = notice;
    if (hasUI) ui.notify(notice, "warning");
    else if (isOnlyRootSession(this.sessionId)) console.error(notice);
  }

  private async askForTrust(
    ui: ExtensionContext["ui"],
    cwd: string,
    files: string[],
    isCurrent: () => boolean,
  ): Promise<HookTrust | undefined> {
    const { allow, save } = await askHookTrust(ui, cwd, files);
    if (!isCurrent()) return undefined;
    const failure = save ? saveProjectTrust(cwd, allow) : undefined;
    await rememberSessionTrust(cwd, allow);
    if (!isCurrent()) return undefined;
    if (failure) ui.notify(`Could not save the trust decision: ${failure}`, "warning");
    const reason = allow ? "approved in this process" : "declined in this process";
    this.lastTrustNotice = skippedHooksNotice(files, reason);
    return { state: allow ? "trusted" : "untrusted", reason };
  }

  private hookInput(event: HookEventName, ctx: ExtensionContext, extra: JsonObject): HookInput {
    const identity = this.identity;
    const root = identity ? rootSession(identity.rootSessionId) : undefined;
    const hookSessionId = identity?.rootSessionId ?? this.sessionId;
    const hookInput: HookInput = {
      session_id: hookSessionId,
      transcript_path: root?.transcriptPath ?? this.transcriptPath,
      cwd: ctx.cwd,
      scratchpad_dir: scratchDirFor(hookSessionId),
      hook_event_name: event,
      permission_mode: "default",
      _claude_env_file: root?.envFile ?? this.envFile,
      [PROJECT_DIR_FIELD]: root?.projectDir ?? (this.projectDir || ctx.cwd),
      ...subagentInputFields(identity),
      ...extra,
    };
    if (this.promptId) hookInput.prompt_id = this.promptId;
    const effort = hookEffort(ctx.thinkingLevel);
    if (effort) hookInput.effort = effort;
    return hookInput;
  }

  private async ensureCwd(ctx: ExtensionContext): Promise<void> {
    if (!this.lastCwd) {
      this.lastCwd = ctx.cwd;
      return;
    }
    if (this.lastCwd === ctx.cwd) return;
    const oldCwd = this.lastCwd;
    this.lastCwd = ctx.cwd;
    if (this.identity) return;
    const result = await this.dispatch("CwdChanged", ctx, { old_cwd: oldCwd, new_cwd: ctx.cwd });
    notify(ctx, result.systemMessages);
    if (result.watchPaths) this.watchers?.replaceDynamicPaths(result.watchPaths);
  }

  private registerCommands(): void {
    this.pi.registerCommand("hooks", {
      description: "Browse configured Claude-compatible hooks",
      handler: async (args, ctx) => {
        const action = args.trim();
        if (action === "trust" || action === "untrust")
          await this.changeProjectTrust(ctx, action === "trust");
        else await this.showHooks(ctx);
      },
    });
    this.pi.registerCommand("add-dir", {
      description: "Add a working directory and run DirectoryAdded hooks",
      handler: (args, ctx) => {
        this.addDirectory(args, ctx);
        return Promise.resolve();
      },
    });
  }

  private trustSummary(): string {
    const { state, reason } = this.projectTrust;
    if (state === "trusted") return `This project is trusted (${reason}).`;
    const skipped = this.projectHookFiles.length
      ? ` Skipped: ${this.projectHookFiles.join(", ")}. Run /hooks trust to allow them.`
      : "";
    return `This project is not trusted (${reason}).${skipped}`;
  }

  private async showHooks(ctx: ExtensionCommandContext): Promise<void> {
    const rows = configuredHookRows(this.currentSources);
    if (rows.length)
      await ctx.ui.select(`Configured hooks (read-only)\n${this.trustSummary()}`, rows);
    else ctx.ui.notify(`No hooks configured. ${this.trustSummary()}`, "info");
  }

  private async changeProjectTrust(ctx: ExtensionCommandContext, allow: boolean): Promise<void> {
    const { cwd, ui } = ctx;
    const generation = this.lifecycleGeneration;
    const failure = saveProjectTrust(cwd, allow);
    await rememberSessionTrust(cwd, allow);
    if (generation !== this.lifecycleGeneration) return;
    this.lastTrustNotice = skippedHooksNotice(this.projectHookFiles, "declined in this process");
    await this.refreshHooks(ctx);
    if (generation !== this.lifecycleGeneration) return;
    if (failure) {
      ui.notify(`Could not save the trust decision: ${failure}`, "warning");
      return;
    }
    if (allow && startedWithoutApproval())
      ui.notify(
        "Saved. This session was started with --no-approve, so project hooks stay off until you restart without it.",
        "info",
      );
    else ui.notify(`Saved. ${this.trustSummary()}`, "info");
  }

  private addDirectory(args: string, ctx: ExtensionCommandContext): void {
    const directory = args.trim();
    if (!directory) {
      ctx.ui.notify("Usage: /add-dir <path>", "warning");
      return;
    }
    const mode = ctx.mode;
    void this.dispatch("DirectoryAdded", ctx, { directory, source: "slash_command" })
      .then((result) => {
        if (!result.systemMessages.length) return;
        this.pi.sendMessage(hooksMessage(result.systemMessages), { deliverAs: "nextTurn" });
      })
      .catch(rethrowUnlessStaleContext);
    if (mode !== "tui") ctx.ui.notify(`Started DirectoryAdded hooks for ${directory}.`, "info");
  }

  private async onRegisterRepoRoot(payload: RuntimeValue): Promise<void> {
    const request = repoRootRequest(payload);
    if (!request) return;
    const ctx = this.supplemental.getContext();
    if (!ctx) {
      request.complete();
      return;
    }
    try {
      await this.dispatch("DirectoryAdded", ctx, {
        directory: request.directory,
        source: "register_repo_root",
      });
    } catch (error: unknown) {
      rethrowUnlessStaleContext(error);
    } finally {
      request.complete();
    }
  }

  private async onWorktreeRemove(payload: RuntimeValue): Promise<void> {
    if (!isWorktreeRemovalRequest(payload)) return;
    this.forgetWorktree(payload.path);
    const ctx = this.supplemental.getContext();
    if (!ctx) return;
    payload.claim();
    let completed = false;
    const complete = (): void => {
      if (completed) return;
      completed = true;
      payload.done();
    };
    try {
      await this.dispatch("WorktreeRemove", ctx, { worktree_path: payload.path });
    } catch (error: unknown) {
      if (!isStaleContextError(error)) throw error;
    } finally {
      complete();
    }
  }

  private disposeExternalProducers(): void {
    if (this.externalProducersDisposed) return;
    this.externalProducersDisposed = true;
    this.lifecycleGeneration += 1;
    this.forgetOwnedWorktrees();
    const unregister = this.unregisterResourceCleanup;
    this.unregisterResourceCleanup = undefined;
    unregister?.();
    this.watchers?.dispose();
    this.watchers = undefined;
    this.supplemental.dispose();
    this.removeDirectoryAddedListener();
    this.removeWorktreeListener();
  }

  private resetSessionCaches(): void {
    this.scratchGrants = undefined;
    this.scratchWarner.reset();
    this.pendingScratchWarnings.clear();
    this.skillGate.reset();
    this.navigationHint.reset();
    this.pendingSkillWarnings.clear();
    this.preToolContext.clear();
    this.toolStarts.clear();
    this.injectedSubagentContext.clear();
    this.promptId = undefined;
  }

  private bindSessionIdentity(ctx: ExtensionContext): void {
    this.unregisterRoot?.();
    this.unregisterRoot = undefined;
    this.identity = resolveSubagentIdentity(this.sessionId, ctx);
    if (this.identity) {
      registerSubagentSession(this.sessionId, this.identity);
      return;
    }
    this.projectDir = ctx.cwd;
    this.unregisterRoot = registerRootSession(
      this.sessionId,
      liveRootSession({
        transcriptPath: () => this.transcriptPath,
        projectDir: () => this.projectDir,
        envFile: () => this.envFile,
        projectTrust: () => this.liveTrust(),
        worktrees: this.worktrees,
        backgroundTasks: () => this.supplemental.getBackgroundTasks(),
      }),
    );
  }

  private watchSessionResourceCleanup(): void {
    this.unregisterResourceCleanup?.();
    const ownedSessionId = this.sessionId;
    this.unregisterResourceCleanup = registerSessionResourceCleanup((cleanupSessionId) => {
      if (cleanupSessionId === undefined || cleanupSessionId === ownedSessionId)
        this.disposeExternalProducers();
    });
  }

  private setupTrigger(): "maintenance" | "init" | undefined {
    if (this.pi.getFlag("maintenance")) return "maintenance";
    if (this.pi.getFlag("init-only") || this.pi.getFlag("init")) return "init";
    return undefined;
  }

  private async runSessionStartHooks(
    event: SessionStartEvent,
    ctx: ExtensionContext,
    isCurrent: () => boolean,
  ): Promise<void> {
    const source = sourceForStart(event.reason);
    const sessionTitle = ctx.sessionManager.getSessionName();
    const extra: JsonObject = { source, model: ctx.model?.id, session_title: sessionTitle };
    if (source === "resume" || source === "fork") Object.assign(extra, resumeCost(ctx));
    const interactive = ctx.mode === "tui" || ctx.mode === "rpc";
    const result = await this.dispatch("SessionStart", ctx, extra);
    if (!isCurrent()) return;
    notify(ctx, result.systemMessages);
    this.watchers = createHookWatchers({
      cwd: ctx.cwd,
      ctx,
      sources: this.currentSources,
      dispatch: this.dispatch,
      onAllowedConfigChange: () => {
        void this.refreshHooks(ctx).catch(rethrowUnlessStaleContext);
      },
    });
    if (result.watchPaths) this.watchers.replaceDynamicPaths(result.watchPaths);
    this.applySessionStart(result, source, interactive);
    if (this.pi.getFlag("init-only")) ctx.shutdown();
  }

  private async onSessionStart(event: SessionStartEvent, ctx: ExtensionContext): Promise<void> {
    this.lifecycleGeneration += 1;
    const generation = this.lifecycleGeneration;
    this.watchers?.dispose();
    this.watchers = undefined;
    this.forgetOwnedWorktrees();
    this.sessionId = ctx.sessionManager.getSessionId() || this.sessionId;
    this.envFile = hookEnvironmentFile(this.sessionId);
    this.transcriptPath = ctx.sessionManager.getSessionFile() ?? "";
    this.projectTrust = UNDECIDED;
    this.hookRefresh = Promise.resolve();
    this.lastTrustNotice = undefined;
    this.applyHookSources(ctx.cwd);
    this.resetSessionCaches();
    this.bindSessionIdentity(ctx);
    this.watchSessionResourceCleanup();
    this.lastCwd = ctx.cwd;
    this.supplemental.setContext(ctx);
    const generationToken = this.supplemental.captureGeneration();
    const isCurrent = (): boolean =>
      generation === this.lifecycleGeneration &&
      this.supplemental.isCurrentGeneration(generationToken);
    await this.refreshHooks(ctx, event.reason);
    if (this.identity || !isCurrent()) return;
    const setupTrigger = this.setupTrigger();
    if (setupTrigger) {
      await this.dispatch("Setup", ctx, { trigger: setupTrigger });
      if (!isCurrent()) return;
    }
    await this.runSessionStartHooks(event, ctx, isCurrent);
  }

  private applySessionStart(result: MergedHookResult, source: string, interactive: boolean): void {
    if (result.sessionTitle && ["startup", "resume", "fork"].includes(source))
      this.pi.setSessionName(result.sessionTitle);
    if (result.initialUserMessage && !interactive)
      this.pi.sendUserMessage(result.initialUserMessage, { deliverAs: "followUp" });
    if (result.additionalContext.length)
      this.pi.sendMessage(hooksMessage(result.additionalContext));
  }

  private resetStopCycle(): void {
    this.stopTaskGeneration += 1;
    this.stopHookActive = false;
    this.stopHookBlocks = 0;
  }

  private async expandSlashCommand(text: string, ctx: ExtensionContext): Promise<PromptExpansion> {
    const expansion = /^\/([^\s]+)(?:\s+(.*))?$/s.exec(text);
    if (!expansion) return { handled: false, context: "" };
    const expansionResult = await this.dispatch("UserPromptExpansion", ctx, {
      expansion_type: "slash_command",
      command_name: expansion[1],
      command_args: expansion[2] ?? "",
      command_source: "user",
      prompt: text,
    });
    if (haltsProcessing(expansionResult)) {
      warnBlockedReason(ctx, expansionResult.reason);
      return { handled: true };
    }
    return { handled: false, context: expansionResult.additionalContext.join("\n") };
  }

  private async submitUserPrompt(
    event: InputEvent,
    ctx: ExtensionContext,
    expansionContext: string,
  ) {
    const result = await this.dispatch("UserPromptSubmit", ctx, {
      prompt: event.text,
      session_title: ctx.sessionManager.getSessionName(),
    });
    notify(ctx, result.systemMessages);
    if (result.sessionTitle) this.pi.setSessionName(result.sessionTitle);
    if (haltsProcessing(result)) {
      const message = result.reason ?? "Prompt blocked by hook";
      warnBlockedReason(
        ctx,
        result.suppressOriginalPrompt ? message : `${message}\n\nOriginal prompt: ${event.text}`,
      );
      return { action: "handled" } as const;
    }
    const promptContext = [expansionContext, ...result.additionalContext].filter(Boolean);
    if (promptContext.length)
      return {
        action: "transform",
        text: `${event.text}\n\n<hook_context>\n${promptContext.join("\n")}\n</hook_context>`,
        images: event.images,
      } as const;
    return { action: "continue" } as const;
  }

  private async onInput(event: InputEvent, ctx: ExtensionContext) {
    if (event.source !== "extension") this.resetStopCycle();
    this.supplemental.setContext(ctx);
    await this.ensureCwd(ctx);
    if (event.source === "extension" || this.identity) return { action: "continue" } as const;
    this.promptId = crypto.randomUUID();
    const expansion = await this.expandSlashCommand(event.text, ctx);
    if (expansion.handled) return { action: "handled" } as const;
    return this.submitUserPrompt(event, ctx, expansion.context);
  }

  private applyPreToolResult(event: ToolCallEvent, result: MergedHookResult): void {
    if (result.additionalContext.length && result.permissionDecision !== "defer")
      this.preToolContext.set(event.toolCallId, result.additionalContext);
    if (
      result.updatedInput &&
      result.permissionDecision !== "deny" &&
      result.permissionDecision !== "defer"
    )
      replaceToolInput(event.input, result.updatedInput);
  }

  private async recordScratchWarnings(event: ToolCallEvent, ctx: ExtensionContext): Promise<void> {
    const scratchWarnings = await this.scratchWarner.check({
      sessionId: ctx.sessionManager.getSessionId(),
      toolName: event.toolName,
      cwd: ctx.cwd,
      destinations: scratchDestinations(event.toolName, event.input),
    });
    if (!scratchWarnings.length) return;
    if (this.pendingScratchWarnings.size >= MAX_PENDING_SCRATCH_WARNINGS)
      this.pendingScratchWarnings.clear();
    this.pendingScratchWarnings.set(event.toolCallId, scratchWarnings);
  }

  private recordSkillWarnings(event: ToolCallEvent, ctx: ExtensionContext): void {
    const toolInput = isRuntimeRecord(event.input) ? event.input : {};
    const skillWarnings = [
      ...this.skillGate.check({
        toolName: event.toolName,
        input: toolInput,
        cwd: ctx.cwd,
        rootSession: !this.identity,
      }),
      ...this.navigationHint.check({ toolName: event.toolName, input: toolInput, cwd: ctx.cwd }),
    ];
    if (!skillWarnings.length) return;
    const owner = event.toolCallId.split("/")[0] ?? event.toolCallId;
    const pending = this.pendingSkillWarnings;
    if (!pending.has(owner) && pending.size >= MAX_PENDING_SCRATCH_WARNINGS) pending.clear();
    pending.set(owner, [...(pending.get(owner) ?? []), ...skillWarnings]);
  }

  private takeToolResultContext(event: ToolResultEvent): string[] {
    const beforeContext = this.preToolContext.get(event.toolCallId) ?? [];
    this.preToolContext.delete(event.toolCallId);
    return beforeContext;
  }

  private takePendingToolWarnings(event: ToolResultEvent): string[] {
    const scratchWarnings = this.pendingScratchWarnings.get(event.toolCallId) ?? [];
    this.pendingScratchWarnings.delete(event.toolCallId);
    if (event.parentToolCallId) return scratchWarnings;
    const skillWarnings = this.pendingSkillWarnings.get(event.toolCallId) ?? [];
    this.pendingSkillWarnings.delete(event.toolCallId);
    return [...scratchWarnings, ...skillWarnings];
  }

  private async onToolCall(event: ToolCallEvent, ctx: ExtensionContext) {
    this.stopHookBlocks = 0;
    this.toolStarts.set(event.toolCallId, Date.now());
    await this.ensureCwd(ctx);
    if (event.toolName === "Agent") return this.onAgentCall(event, ctx);
    return this.runPreToolUse(event, ctx);
  }

  private async onAgentCall(event: CustomToolCallEvent, ctx: ExtensionContext) {
    const generation = this.lifecycleGeneration;
    const worktree = await createHookWorktree(this.dispatch, ctx, event);
    if (worktree.kind === "blocked") return { block: true, reason: worktree.reason };
    const ended = { block: true, reason: "The session ended before the agent started" };
    if (generation !== this.lifecycleGeneration) return ended;
    const outcome = await this.runPreToolUse(event, ctx);
    if (outcome || worktree.kind === "none") return outcome;
    const directory = await canonicalPath(worktree.path);
    if (generation !== this.lifecycleGeneration) return ended;
    this.ownedWorktrees.add(directory);
    this.trustedWorktrees().add(directory);
    offerWorktree(this.sessionId, event.toolCallId, directory);
    return undefined;
  }

  private onToolExecutionEnd(event: ToolExecutionEndEvent): void {
    const unused = withdrawWorktree(this.sessionId, event.toolCallId);
    if (unused !== undefined) this.forgetWorktree(unused);
  }

  private async runPreToolUse(event: ToolCallEvent, ctx: ExtensionContext) {
    const result = await this.dispatch("PreToolUse", ctx, {
      tool_name: claudeToolName(event.toolName),
      tool_input: toJsonObject(event.input),
      tool_use_id: event.toolCallId,
    });
    notify(ctx, result.systemMessages);
    this.applyPreToolResult(event, result);
    await this.recordScratchWarnings(event, ctx);
    if (result.invocations.some((invocation) => invocation.status === "cancelled"))
      return { block: true, reason: "Cancelled before the PreToolUse hooks finished" };
    const blocked = result.blocked || result.permissionDecision === "deny" || !result.continue;
    if (!blocked) {
      this.recordSkillWarnings(event, ctx);
      return undefined;
    }
    return {
      block: true,
      reason: result.reason ?? "Blocked by hook",
      terminate: !result.continue,
    };
  }

  private trustedWorktrees(): Set<string> {
    const root = this.identity && rootSession(this.identity.rootSessionId);
    return root?.worktrees ?? this.worktrees;
  }

  private forgetWorktree(directory: string): void {
    this.ownedWorktrees.delete(directory);
    this.trustedWorktrees().delete(directory);
  }

  private forgetOwnedWorktrees(): void {
    withdrawSessionWorktrees(this.sessionId);
    for (const directory of this.ownedWorktrees) this.forgetWorktree(directory);
  }

  private async onToolResult(event: ToolResultEvent, ctx: ExtensionContext) {
    const name = event.isError ? "PostToolUseFailure" : "PostToolUse";
    const toolName = claudeToolName(event.toolName);
    const started = this.toolStarts.get(event.toolCallId);
    this.toolStarts.delete(event.toolCallId);
    const result = await this.dispatch(name, ctx, toolResultHookInput(event, toolName, started));
    notify(ctx, result.systemMessages);
    if (!result.continue) {
      warnBlockedReason(ctx, result.reason);
      ctx.abort();
    }
    const pendingWarnings = this.takePendingToolWarnings(event);
    const appended = [
      ...this.takeToolResultContext(event),
      ...result.additionalContext,
      ...new Set(hookFeedback(result)),
      ...pendingWarnings,
    ].map(textPart);
    return toolResultReplacement(event.content, appended, updatedToolOutputText(result, toolName));
  }

  private async onSessionBeforeCompact(event: SessionBeforeCompactEvent, ctx: ExtensionContext) {
    if (await isBackgroundAdoptionRequest(ctx, event)) return undefined;
    const manual = event.reason === "manual";
    const extra: JsonObject = {
      trigger: manual ? "manual" : "auto",
      custom_instructions: manual ? (event.customInstructions ?? null) : null,
    };
    const result = await this.dispatch("PreCompact", ctx, extra, event.signal);
    if (haltsProcessing(result)) return { cancel: true };
    return undefined;
  }

  private async onSessionCompact(event: SessionCompactEvent, ctx: ExtensionContext): Promise<void> {
    this.injectedSubagentContext.clear();
    this.skillGate.reset();
    const interactive = ctx.mode === "tui" || ctx.mode === "rpc";
    const generation = this.lifecycleGeneration;
    if (!isBackgroundAdoptionEntry(ctx, event.compactionEntry))
      await this.dispatch("PostCompact", ctx, {
        trigger: event.reason === "manual" ? "manual" : "auto",
        compact_summary: event.compactionEntry.summary,
      });
    if (this.identity || generation !== this.lifecycleGeneration) return;
    const result = await this.dispatch("SessionStart", ctx, {
      source: "compact",
      model: ctx.model?.id,
      session_title: ctx.sessionManager.getSessionName(),
    });
    if (generation !== this.lifecycleGeneration) return;
    this.applySessionStart(result, "compact", interactive);
  }

  private noteAgentPromptOptions(event: BeforeAgentStartEvent): void {
    const skills = event.systemPromptOptions.skills;
    if (Array.isArray(skills)) this.skillGate.setSkills(skills);
    const selectedTools = event.systemPromptOptions.selectedTools;
    if (Array.isArray(selectedTools)) this.navigationHint.setTools(selectedTools);
    if (event.messageType === "user" && isStringValue(event.prompt))
      this.skillGate.notePrompt(event.prompt);
  }

  private async subagentStartContext(ctx: ExtensionContext) {
    const result = await this.dispatch("SubagentStart", ctx);
    const fresh = result.additionalContext.filter(
      (text) => !this.injectedSubagentContext.has(text),
    );
    for (const text of fresh) this.injectedSubagentContext.add(text);
    if (!fresh.length) return undefined;
    return { message: hooksMessage(fresh) };
  }

  private async submitCustomPrompt(event: BeforeAgentStartEvent, ctx: ExtensionContext) {
    if (event.messageType !== "custom") return undefined;
    this.promptId = crypto.randomUUID();
    const result = await this.dispatch("UserPromptSubmit", ctx, {
      prompt: textContent(event.message.content),
      session_title: ctx.sessionManager.getSessionName(),
    });
    notify(ctx, result.systemMessages);
    if (result.sessionTitle) this.pi.setSessionName(result.sessionTitle);
    if (haltsProcessing(result)) {
      warnBlockedReason(ctx, result.reason ?? "Prompt blocked by hook");
      ctx.abort();
      return undefined;
    }
    if (!result.additionalContext.length) return undefined;
    return { message: hooksMessage(result.additionalContext) };
  }

  private async onBeforeAgentStart(event: BeforeAgentStartEvent, ctx: ExtensionContext) {
    this.noteAgentPromptOptions(event);
    if (this.identity) return this.subagentStartContext(ctx);
    return this.submitCustomPrompt(event, ctx);
  }

  private async onModelSelect(event: ModelSelectEvent, ctx: ExtensionContext): Promise<void> {
    if (this.identity || !event.previousModel) return;
    const { contextTokens, idleSeconds } = modelSwitchUsage(ctx);
    const cacheWrite = event.model.cost.cacheWrite;
    const result = await this.dispatch("PostModelSwitch", ctx, {
      from_model: event.previousModel.id,
      to_model: event.model.id,
      requested_model: event.model.id,
      source: MODEL_SWITCH_SOURCES[event.source],
      context_tokens: contextTokens,
      prompt_cache_warm: idleSeconds < PROMPT_CACHE_TTL_SECONDS,
      cache_ttl: "5m",
      estimated_cache_write_usd: (contextTokens * cacheWrite) / 1_000_000,
      pricing: cacheWrite > 0 ? "catalog" : "default",
    });
    if (!result.additionalContext.length) return;
    this.pi.sendMessage(hooksMessage(result.additionalContext), { deliverAs: "nextTurn" });
  }

  private isCurrentStopCycle(cycle: StopCycle): boolean {
    return (
      cycle.generation === this.lifecycleGeneration &&
      cycle.taskGeneration === this.stopTaskGeneration
    );
  }

  private settleStopHook(): void {
    this.stopHookActive = false;
    this.stopHookBlocks = 0;
  }

  private skipStopContinuation(cycle: StopCycle): void {
    this.settleStopHook();
    const epoch = readStopState(cycle.stopRoot).epoch;
    if (this.stopNoticeEpoch === epoch) return;
    this.stopNoticeEpoch = epoch;
    if (cycle.ctx.hasUI)
      cycle.ctx.ui.notify("Stop hook continuation skipped: session work is stopped.", "info");
  }

  private async reportStopFailure(last: AssistantMessage, cycle: StopCycle): Promise<void> {
    this.stopHookActive = false;
    if (this.identity) return;
    const errorText = last.errorMessage ?? textOf(last);
    await this.dispatch("StopFailure", cycle.ctx, {
      error: stopFailureType(errorText),
      error_details: errorText,
      last_assistant_message: errorText,
    });
    if (!this.isCurrentStopCycle(cycle)) return;
    this.stopHookActive = false;
  }

  private dispatchStop(
    ctx: ExtensionContext,
    last: AgentEndEvent["messages"][number] | undefined,
  ): Promise<MergedHookResult> {
    const identity = this.identity;
    const subagentFields: JsonObject = identity
      ? { agent_transcript_path: this.transcriptPath }
      : {};
    const backgroundTasks = identity
      ? (rootSession(identity.rootSessionId)?.backgroundTasks() ?? [])
      : this.supplemental.getBackgroundTasks();
    return this.dispatch(identity ? "SubagentStop" : "Stop", ctx, {
      stop_hook_active: this.stopHookActive,
      ...subagentFields,
      last_assistant_message: textOf(last),
      background_tasks: backgroundTasks,
      session_crons: [],
    });
  }

  private continueAfterStop(result: MergedHookResult): void {
    const continuation =
      result.blocked && result.reason ? result.reason : result.additionalContext.join("\n");
    if (!continuation) {
      this.settleStopHook();
      return;
    }
    const cap = stopHookBlockCap();
    this.stopHookBlocks += 1;
    if (this.stopHookBlocks >= cap) {
      this.stopHookActive = false;
      return;
    }
    this.stopHookActive = true;
    this.pi.sendUserMessage(continuation, { deliverAs: "followUp" });
  }

  private async onAgentEnd(event: AgentEndEvent, ctx: ExtensionContext): Promise<void> {
    const cycle: StopCycle = {
      generation: this.lifecycleGeneration,
      taskGeneration: this.stopTaskGeneration,
      stopRoot: this.identity?.rootSessionId ?? this.sessionId,
      ctx,
    };
    const last = event.messages.findLast((message) => message.role === "assistant");
    if (last?.role === "assistant" && last.stopReason === "error") {
      await this.reportStopFailure(last, cycle);
      return;
    }
    if (last?.role === "assistant" && last.stopReason === "aborted") {
      this.settleStopHook();
      return;
    }
    if (readStopState(cycle.stopRoot).closed) {
      this.skipStopContinuation(cycle);
      return;
    }
    const result = await this.dispatchStop(ctx, last);
    if (!this.isCurrentStopCycle(cycle)) return;
    notify(ctx, result.systemMessages);
    if (readStopState(cycle.stopRoot).closed) {
      this.skipStopContinuation(cycle);
      return;
    }
    if (!result.continue) {
      warnBlockedReason(ctx, result.reason);
      this.settleStopHook();
      return;
    }
    this.continueAfterStop(result);
  }

  private async onSessionShutdown(
    event: SessionShutdownEvent,
    ctx: ExtensionContext,
  ): Promise<void> {
    this.disposeExternalProducers();
    const mode = ctx.mode;
    const engines = () => [this.engine, ...this.retiredEngines];
    const drained = () => Promise.all(engines().map((engine) => engine.waitForBackground()));
    for (const engine of engines()) engine.cancelBackground();
    const deadline = Date.now() + sessionEndBudget(sessionEndHandlers(this.currentSources));
    if (this.identity) unregisterSubagentSession(this.sessionId);
    else {
      this.unregisterRoot?.();
      this.unregisterRoot = undefined;
      await this.dispatch("SessionEnd", ctx, { reason: endReason(event.reason, mode) });
    }
    await settledBefore(drained(), deadline);
    for (const engine of engines()) engine.cancelBackground();
    await drained();
    removeHookEnvironment(this.envFile);
  }
}
