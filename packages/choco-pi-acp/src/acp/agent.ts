import { PiRpcProcess, PiRpcSpawnError } from "../pi-rpc/process.ts";
import { parseSlashInvocation, type SlashInvocation } from "./pi-commands.ts";
import {
  type LoadSessionRequest,
  type InitializeRequest,
  type ListSessionsRequest,
  RequestError,
  type InitializeResponse,
  type NewSessionRequest,
  type AuthenticateRequest,
  type PromptRequest,
  type PromptResponse,
  type StopReason,
  type CancelNotification,
  type ListSessionsResponse,
  type SessionInfo,
  type LoadSessionResponse,
  type DeleteSessionRequest,
  type DeleteSessionResponse,
  type SetSessionModeRequest,
  type SetSessionModeResponse,
  type SetSessionConfigOptionRequest,
  type SetSessionConfigOptionResponse,
} from "@agentclientprotocol/sdk/unstable";
import type { AcpConnection, PiAcpSession, StopReason as SessionStopReason } from "./session.ts";
import { PI_ACP_MAX_LIVE_SESSIONS, SessionManager } from "./session-manager.ts";
import { SessionStore } from "./session-store.ts";
import {
  recordField,
  booleanField,
  stringField,
  type PiCommands,
  type PiState,
  type PiAvailableModels,
  type PiMessages,
  arrayField,
} from "../pi-rpc/protocol.ts";
import { type BoundaryValue, boundaryText, isString, promiseFrom } from "../boundary.ts";
import { getEnableSkillCommands, getQuietStartup, getAgentDir } from "./pi-settings.ts";
import { access, readdir, readFile, stat, unlink } from "node:fs/promises";
import packageJson from "../../package.json" with { type: "json" };
import { findPiSession, listPiSessions } from "./pi-sessions.ts";
import { getAuthMethods } from "./auth.ts";
import { SessionCommandCatalogs } from "./agent-command-catalogs.ts";
import { replayPiMessages } from "./agent-history-replay.ts";
import { runBuiltinCommand } from "./agent-builtin-commands.ts";
import { isAbsolute, join, basename } from "node:path";
import { type FileSlashCommand, loadSlashCommands } from "./slash-commands.ts";
import { missingPiCapability, attemptRpc, failureText } from "./agent-rpc.ts";
import { maybeAuthRequiredError } from "./auth-required.ts";
import {
  getSessionConfiguration,
  setSessionModel,
  emitConfigOptionsUpdate,
  isThinkingLevel,
  MODEL_CONFIG_ID,
  THOUGHT_LEVEL_CONFIG_ID,
} from "./agent-session-config.ts";
import { promptToPiMessage } from "./translate/prompt.ts";
import { probePiStartup, startupInfoAgentDirs } from "./agent-pi-version.ts";

export { readPiVersion, findPiChangelog, startupInfoAgentDirs } from "./agent-pi-version.ts";

type PackageIdentity = {
  name?: string;
  version?: string;
};

type StoredSessionLocation = {
  cwd: string;
  sessionFile: string;
};

export type PiAcpAgentConfig = {
  piCommand?: string;
};

type RestoreSessionOptions = {
  cwd?: string;
  mcpServers?: LoadSessionRequest["mcpServers"];
};

export type SessionManagerLike = Pick<
  SessionManager,
  "create" | "maybeGet" | "getOrCreate" | "close" | "disposeAll" | "shutdownAll"
> & {
  retainRecent?: SessionManager["retainRecent"];
};

export type SessionStoreLike = Pick<SessionStore, "get" | "upsert" | "delete">;

function clientSupportsTerminalAuthMeta(params: InitializeRequest): boolean {
  const capabilities = recordField(params, "clientCapabilities");
  const metadata = recordField(capabilities, "_meta");
  return booleanField(metadata, "terminal-auth") === true;
}

function listSessionsCwd(params: ListSessionsRequest): string | undefined {
  const cwd = stringField(params, "cwd");
  return cwd?.trim() ? cwd : undefined;
}

type NewSessionStartup = {
  state: PiState | null;
  availableModels: PiAvailableModels | null;
  commands: PiCommands | null;
};

function missingModelAuthError(): RequestError {
  return RequestError.authRequired(
    { authMethods: getAuthMethods() },
    "Configure an API key or log in with an OAuth provider.",
  );
}

function newSessionStartupFailure(
  availableModels: PiAvailableModels | null,
  availableModelsErr: BoundaryValue,
  stateErr: BoundaryValue,
): RequestError | null {
  const availableModelsAuthErr = maybeAuthRequiredError(availableModelsErr);
  if (availableModelsAuthErr) return availableModelsAuthErr;
  if (availableModelsErr) return RequestError.internalError({}, failureText(availableModelsErr));

  const rawModelsCount = Array.isArray(availableModels?.models) ? availableModels.models.length : 0;
  if (rawModelsCount === 0) return missingModelAuthError();
  if (stateErr && maybeAuthRequiredError(stateErr)) return missingModelAuthError();
  return null;
}

function quietStartupPrelude(updateNotice: string | null): string {
  return updateNotice ? updateNotice + "\n" : "";
}

function promptFileCommandData(fileCommands: FileSlashCommand[]): BoundaryValue {
  return {
    commands: fileCommands.map((command) => ({
      name: command.name,
      description: command.description,
      source: "prompt",
      location: command.source,
    })),
  };
}

type PromptCancellation = { cancelled: boolean };

function promptStopReason(result: SessionStopReason, cancellation: PromptCancellation): StopReason {
  if (result !== "error") return result;
  return cancellation.cancelled ? "cancelled" : "end_turn";
}

const pkg: PackageIdentity = { name: packageJson.name, version: packageJson.version };

export class PiAcpAgent {
  private readonly conn: AcpConnection;
  private readonly sessions: SessionManagerLike;
  private readonly store: SessionStoreLike = new SessionStore();
  private readonly restoringSessions = new Map<string, Promise<PiAcpSession>>();
  private readonly commandCatalogs = new SessionCommandCatalogs();
  private readonly promptCancellations = new Map<string, Set<PromptCancellation>>();
  private readonly piCommand?: string;
  private generation = 0;
  private active = true;

  dispose(): void {
    if (!this.active) return;
    this.active = false;
    this.generation += 1;
    this.commandCatalogs.clear();
    this.sessions.disposeAll();
  }

  async shutdown(graceMs?: number): Promise<void> {
    if (!this.active) return;
    const sessions = this.sessions;
    this.active = false;
    this.generation += 1;
    this.commandCatalogs.clear();
    await sessions.shutdownAll(graceMs);
  }

  private lastSessionCwd: string | null = null;

  constructor(conn: AcpConnection, config?: PiAcpAgentConfig) {
    this.conn = conn;
    this.sessions = new SessionManager();
    this.piCommand = config?.piCommand ?? process.env.PI_ACP_PI_COMMAND;
  }

  private assertCurrent(generation: number): void {
    if (!this.active || this.generation !== generation) {
      throw new Error("Pi ACP agent is shutting down");
    }
  }

  private async publishCommandCatalog(session: PiAcpSession, data?: BoundaryValue): Promise<void> {
    const generation = this.generation;
    const sessionId = session.sessionId;
    const proc = session.proc;
    const conn = this.conn;
    const cwd = session.cwd ?? process.cwd();
    const enableSkillCommands = getEnableSkillCommands(cwd);
    this.assertCurrent(generation);

    const emptyCommands: PiCommands = { commands: [] };
    const commandData: BoundaryValue =
      data ?? (proc.getCommands ? await proc.getCommands() : emptyCommands);
    this.assertCurrent(generation);
    if (this.sessions.maybeGet(sessionId)?.proc !== proc) {
      throw new Error(`Pi ACP session was replaced while refreshing commands: ${sessionId}`);
    }

    const catalog = this.commandCatalogs.replace(sessionId, proc, commandData, enableSkillCommands);
    const { availableCommands } = catalog.snapshot();
    await conn.sessionUpdate({
      sessionId,
      update: {
        sessionUpdate: "available_commands_update",
        availableCommands: [...availableCommands],
      },
    });
    this.assertCurrent(generation);
  }

  async refreshAvailableCommands(sessionId: string): Promise<void> {
    const generation = this.generation;
    this.assertCurrent(generation);
    const session = await this.restoreSession(sessionId);
    this.assertCurrent(generation);
    await this.publishCommandCatalog(session);
    this.assertCurrent(generation);
  }

  private async cleanupFailedNewSession(sessionId: string, state?: PiState | null): Promise<void> {
    this.sessions.close(sessionId);

    const stateFile = state?.sessionFile;
    const sessionFile = stateFile?.trim() ? stateFile : this.store.get(sessionId)?.sessionFile;

    if (sessionFile?.trim()) await removeSessionFile(sessionFile);

    this.store.delete(sessionId);
  }

  private async findStoredSession(sessionId: string): Promise<StoredSessionLocation | null> {
    const stored = this.store.get(sessionId);
    if (stored?.cwd && stored?.sessionFile) {
      return { cwd: stored.cwd, sessionFile: stored.sessionFile };
    }

    const piSession = await findPiSession(sessionId);
    if (!piSession) return null;

    this.store.upsert({
      sessionId,
      cwd: piSession.cwd,
      sessionFile: piSession.sessionFile,
    });

    return {
      cwd: piSession.cwd,
      sessionFile: piSession.sessionFile,
    };
  }

  private async restoreSession(
    sessionId: string,
    opts?: RestoreSessionOptions,
  ): Promise<PiAcpSession> {
    const generation = this.generation;
    const sessions = this.sessions;
    const conn = this.conn;
    const piCommand = this.piCommand;
    const restoringSessions = this.restoringSessions;
    this.assertCurrent(generation);
    const existing = this.sessions.maybeGet(sessionId);
    if (existing) return existing;

    const inFlight = this.restoringSessions.get(sessionId);
    if (inFlight) return inFlight;

    const restorePromise = (async () => {
      const stored = await this.findStoredSession(sessionId);
      this.assertCurrent(generation);
      if (!stored) {
        throw RequestError.invalidParams(`Unknown sessionId: ${sessionId}`);
      }

      const cwd = opts?.cwd ?? stored.cwd;

      let proc: PiRpcProcess;
      try {
        proc = await PiRpcProcess.spawn({
          cwd,
          sessionPath: stored.sessionFile,
          piCommand,
        });
      } catch (error) {
        if (error instanceof PiRpcSpawnError) {
          throw RequestError.internalError({ code: error.code }, error.message);
        }
        throw error;
      }

      try {
        this.assertCurrent(generation);
      } catch (error) {
        await proc.shutdown();
        throw error;
      }

      let session: PiAcpSession;
      try {
        session = sessions.getOrCreate(sessionId, {
          cwd,
          mcpServers: opts?.mcpServers ?? [],
          conn,
          proc,
          fileCommands: [],
        });
      } catch (error) {
        await proc.shutdown();
        throw error;
      }

      this.lastSessionCwd = cwd;
      this.store.upsert({ sessionId, cwd, sessionFile: stored.sessionFile });

      return session;
    })();

    restoringSessions.set(sessionId, restorePromise);

    try {
      return await restorePromise;
    } finally {
      if (restoringSessions.get(sessionId) === restorePromise) restoringSessions.delete(sessionId);
    }
  }

  initialize(params: InitializeRequest): Promise<InitializeResponse> {
    return promiseFrom(() => {
      const supportedVersion = 1;
      const requested = params.protocolVersion;

      return {
        protocolVersion: requested === supportedVersion ? requested : supportedVersion,
        agentInfo: {
          name: pkg.name ?? "pi-acp",
          title: "pi ACP adapter",
          version: pkg.version ?? "0.0.0",
        },
        authMethods: getAuthMethods({
          supportsTerminalAuthMeta: clientSupportsTerminalAuthMeta(params),
        }),
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: { http: false, sse: false },
          promptCapabilities: {
            image: true,
            audio: false,
            embeddedContext: process.env.PI_ACP_ENABLE_EMBEDDED_CONTEXT === "true",
          },
          sessionCapabilities: {
            list: {},
            delete: {},
          },
        },
      };
    });
  }

  async newSession(params: NewSessionRequest) {
    if (!isAbsolute(params.cwd)) {
      throw RequestError.invalidParams(`cwd must be an absolute path: ${params.cwd}`);
    }

    const generation = this.generation;
    const cwd = params.cwd;
    const conn = this.conn;
    this.assertCurrent(generation);
    this.lastSessionCwd = cwd;

    const fileCommands = await loadSlashCommands(cwd);
    this.assertCurrent(generation);
    const enableSkillCommands = getEnableSkillCommands(cwd);
    const startupProbe = probePiStartup(this.piCommand);

    const session = await this.sessions.create({
      cwd,
      mcpServers: params.mcpServers,
      conn: this.conn,
      fileCommands: [],
      piCommand: this.piCommand,
    });
    this.assertCurrent(generation);
    const proc = session.proc;
    const sessionId = session.sessionId;

    const startup = await this.fetchNewSessionStartup(sessionId, proc, generation);
    const { configOptions, models, modes } = await getSessionConfiguration(proc, {
      state: startup.state,
      availableModels: startup.availableModels,
    });
    this.assertCurrent(generation);

    const quietStartup = getQuietStartup(cwd);
    const { piVersion, updateNotice } = await startupProbe;
    this.assertCurrent(generation);

    const preludeText = quietStartup
      ? quietStartupPrelude(updateNotice)
      : await buildStartupInfo({ cwd, updateNotice, piVersion });
    this.assertCurrent(generation);
    if (preludeText) session.setStartupInfo(preludeText);

    this.sessions.retainRecent?.(sessionId, PI_ACP_MAX_LIVE_SESSIONS);

    const initialCommandData: BoundaryValue =
      startup.commands ?? promptFileCommandData(fileCommands);
    this.commandCatalogs.replace(sessionId, proc, initialCommandData, enableSkillCommands);

    if (preludeText) this.scheduleStartupInfo(session, generation);
    this.scheduleAvailableCommandsUpdate(conn, sessionId, proc, generation);

    return {
      sessionId,
      configOptions,
      models,
      modes,
      _meta: {
        piAcp: {
          startupInfo: preludeText || null,
        },
      },
    };
  }

  private async fetchNewSessionStartup(
    sessionId: string,
    proc: PiAcpSession["proc"],
    generation: number,
  ): Promise<NewSessionStartup> {
    if (!proc.getState) throw missingPiCapability("get_state");
    if (!proc.getAvailableModels) throw missingPiCapability("get_available_models");

    const [stateAttempt, availableModelsAttempt, commandsAttempt] = await Promise.all([
      attemptRpc(proc.getState()),
      attemptRpc(proc.getAvailableModels()),
      proc.getCommands ? attemptRpc(proc.getCommands()) : Promise.resolve(null),
    ]);
    this.assertCurrent(generation);

    const state: PiState | null = stateAttempt.value;
    const availableModels: PiAvailableModels | null = availableModelsAttempt.value;
    const failure = newSessionStartupFailure(
      availableModels,
      availableModelsAttempt.error,
      stateAttempt.error,
    );
    if (failure) {
      await this.cleanupFailedNewSession(sessionId, state);
      throw failure;
    }

    const commands: PiCommands | null = commandsAttempt?.value ?? null;
    return { state, availableModels, commands };
  }

  private scheduleStartupInfo(session: PiAcpSession, generation: number): void {
    setTimeout(() => {
      if (this.active && this.generation === generation) session.sendStartupInfoIfPending();
    }, 0);
  }

  private scheduleAvailableCommandsUpdate(
    conn: AcpConnection,
    sessionId: string,
    proc: PiAcpSession["proc"],
    generation: number,
  ): void {
    setTimeout(() => {
      if (!this.active || this.generation !== generation) return;
      const owned = this.commandCatalogs.get(sessionId);
      if (owned?.proc !== proc) return;
      const { availableCommands } = owned.catalog.snapshot();
      void conn.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [...availableCommands],
        },
      });
    }, 0);
  }

  authenticate(_params: AuthenticateRequest): Promise<void> {
    return Promise.resolve();
  }

  async prompt(params: PromptRequest): Promise<PromptResponse> {
    const generation = this.generation;
    this.assertCurrent(generation);
    const cancellation: PromptCancellation = { cancelled: false };
    const requestedId = params.sessionId;
    const cancellations = this.promptCancellations;
    const active = cancellations.get(requestedId) ?? new Set<PromptCancellation>();
    active.add(cancellation);
    cancellations.set(requestedId, active);
    try {
      return await this.promptSession(params, generation, cancellation);
    } finally {
      active.delete(cancellation);
      if (active.size === 0) cancellations.delete(requestedId);
    }
  }

  private async promptSession(
    params: PromptRequest,
    generation: number,
    cancellation: PromptCancellation,
  ): Promise<PromptResponse> {
    const existing = this.sessions.maybeGet(params.sessionId);
    existing?.activate?.();
    const session = await this.restoreSession(params.sessionId);
    this.assertCurrent(generation);
    if (cancellation.cancelled) return { stopReason: "cancelled" };

    session.activate?.();
    const sessionId = session.sessionId;
    const sessions = this.sessions;
    try {
      return await this.promptActive(params, session, generation, cancellation);
    } finally {
      if (
        this.active &&
        this.generation === generation &&
        sessions.maybeGet(sessionId) === session
      ) {
        session.markIdle?.();
      }
    }
  }

  private async promptActive(
    params: PromptRequest,
    session: PiAcpSession,
    generation: number,
    cancellation: PromptCancellation,
  ): Promise<PromptResponse> {
    session.beginClientPrompt?.();
    const { message, images } = promptToPiMessage(
      params.prompt,
      process.env.PI_ACP_ENABLE_EMBEDDED_CONTEXT === "true",
    );
    const invocation = parseSlashInvocation(message);

    if (message.startsWith("/") && (!invocation || images.length > 0)) {
      throw RequestError.invalidParams(
        {},
        "Slash commands must be a single text line without image attachments.",
      );
    }

    if (invocation) {
      const handled = await this.runSlashInvocation(session, invocation, generation, cancellation);
      if (handled) return handled;
    }
    if (cancellation.cancelled) return { stopReason: "cancelled" };

    const result = await session.prompt(message, images);
    return { stopReason: promptStopReason(result, cancellation) };
  }

  private async runSlashInvocation(
    session: PiAcpSession,
    invocation: SlashInvocation,
    generation: number,
    cancellation: PromptCancellation,
  ): Promise<PromptResponse | undefined> {
    const ownedCatalog = this.commandCatalogs.get(session.sessionId);
    if (ownedCatalog?.proc !== session.proc) {
      await this.publishCommandCatalog(session);
      this.assertCurrent(generation);
      if (cancellation.cancelled) return { stopReason: "cancelled" };
    }

    const command = this.commandCatalogs.entry(session.sessionId, session.proc, invocation.name);
    if (!command) {
      throw RequestError.invalidParams(
        {},
        `Unknown or unavailable slash command: /${invocation.name}`,
      );
    }

    if (command.source === "extension") {
      return this.runExtensionCommand(session, invocation, generation, cancellation);
    }
    if (command.source !== "builtin") return undefined;
    return runBuiltinCommand(session, invocation, {
      piCommand: this.piCommand,
      assertCurrent: () => {
        this.assertCurrent(generation);
      },
    });
  }

  private async runExtensionCommand(
    session: PiAcpSession,
    invocation: SlashInvocation,
    generation: number,
    cancellation: PromptCancellation,
  ): Promise<PromptResponse> {
    const sessionId = session.sessionId;
    const proc = session.proc;
    await proc.prompt(invocation.text, []);
    this.assertCurrent(generation);

    if (this.sessions.maybeGet(sessionId)?.proc === proc) {
      try {
        await this.publishCommandCatalog(session);
      } catch {}
      this.assertCurrent(generation);
    }

    return { stopReason: cancellation.cancelled ? "cancelled" : "end_turn" };
  }

  async cancel(params: CancelNotification): Promise<void> {
    for (const prompt of this.promptCancellations.get(params.sessionId) ?? []) {
      prompt.cancelled = true;
    }
    const session = this.sessions.maybeGet(params.sessionId);
    if (!session) return;
    await session.cancel();
  }

  async listSessions(params: ListSessionsRequest): Promise<ListSessionsResponse> {
    let effectiveCwd: string | undefined =
      listSessionsCwd(params) ?? this.lastSessionCwd ?? undefined;
    if (!effectiveCwd) {
      try {
        effectiveCwd = process.cwd();
      } catch {
        effectiveCwd = undefined;
      }
    }
    const filtered = await listPiSessions(effectiveCwd);

    const offset = params.cursor ? Number.parseInt(params.cursor, 10) : 0;
    const start = Number.isFinite(offset) && offset > 0 ? offset : 0;

    const PAGE_SIZE = 50;
    const page = filtered.slice(start, start + PAGE_SIZE);

    const sessions: SessionInfo[] = page.map((s) => ({
      sessionId: s.sessionId,
      cwd: s.cwd,
      title: s.title,
      updatedAt: s.updatedAt,
    }));

    const nextCursor = start + PAGE_SIZE < filtered.length ? String(start + PAGE_SIZE) : null;

    return { sessions, nextCursor, _meta: {} };
  }

  async loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
    if (!isAbsolute(params.cwd)) {
      throw RequestError.invalidParams(`cwd must be an absolute path: ${params.cwd}`);
    }
    const generation = this.generation;

    this.sessions.close(params.sessionId);

    this.lastSessionCwd = params.cwd;

    const stored = await this.findStoredSession(params.sessionId);
    this.assertCurrent(generation);
    if (!stored) {
      throw RequestError.invalidParams(`Unknown sessionId: ${params.sessionId}`);
    }

    const enableSkillCommands = getEnableSkillCommands(params.cwd);
    const session = await this.restoreSession(params.sessionId, {
      cwd: params.cwd,
      mcpServers: params.mcpServers,
    });
    const proc = session.proc;
    const fileCommands = await loadSlashCommands(params.cwd);
    this.assertCurrent(generation);

    this.sessions.retainRecent?.(session.sessionId, PI_ACP_MAX_LIVE_SESSIONS);

    this.store.upsert({
      sessionId: params.sessionId,
      cwd: params.cwd,
      sessionFile: stored.sessionFile,
    });

    if (!proc.getMessages) throw missingPiCapability("get_messages");
    const data: PiMessages = await proc.getMessages();
    await replayPiMessages(session, data.messages, params.cwd);

    const { configOptions, models, modes } = await getSessionConfiguration(proc);
    let loadCommandData: BoundaryValue;
    try {
      if (!proc.getCommands) throw missingPiCapability("get_commands");
      loadCommandData = await proc.getCommands();
    } catch {
      loadCommandData = {
        commands: fileCommands.map((command) => ({
          name: command.name,
          description: command.description,
          source: "prompt",
          location: command.source,
        })),
      };
    }
    const loadCatalog = this.commandCatalogs.replace(
      session.sessionId,
      proc,
      loadCommandData,
      enableSkillCommands,
    );

    const response = {
      configOptions,
      models,
      modes,
      _meta: {
        piAcp: {
          startupInfo: null,
        },
      },
    };

    setTimeout(() => {
      const { availableCommands } = loadCatalog.snapshot();
      void this.conn.sessionUpdate({
        sessionId: session.sessionId,
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [...availableCommands],
        },
      });
    }, 0);

    return response;
  }

  async deleteSession(params: DeleteSessionRequest): Promise<DeleteSessionResponse> {
    const stored = this.store.get(params.sessionId);
    const piSession = await findPiSession(params.sessionId);

    if (!stored && !piSession) {
      return {};
    }

    const sessionFile = stored?.sessionFile ?? piSession?.sessionFile;

    if (sessionFile) await removeSessionFile(sessionFile);

    this.store.delete(params.sessionId);

    return {};
  }

  async setSessionMode(params: SetSessionModeRequest): Promise<SetSessionModeResponse> {
    const session = await this.restoreSession(params.sessionId);

    const mode = params.modeId;
    if (!isThinkingLevel(mode)) {
      throw RequestError.invalidParams(`Unknown modeId: ${mode}`);
    }

    if (!session.proc.setThinkingLevel) throw missingPiCapability("set_thinking_level");
    await session.proc.setThinkingLevel(mode);

    void this.conn.sessionUpdate({
      sessionId: session.sessionId,
      update: {
        sessionUpdate: "current_mode_update",
        currentModeId: mode,
      },
    });

    await emitConfigOptionsUpdate(this.conn, session.sessionId, session.proc);

    return {};
  }

  async setSessionConfigOption(
    params: SetSessionConfigOptionRequest,
  ): Promise<SetSessionConfigOptionResponse> {
    const session = await this.restoreSession(params.sessionId);
    const configId = params.configId;

    if (!isString(params.value)) {
      throw RequestError.invalidParams(`Expected string value for config option: ${configId}`);
    }

    if (configId === MODEL_CONFIG_ID) {
      await setSessionModel(session.proc, params.value);
    } else if (configId === THOUGHT_LEVEL_CONFIG_ID) {
      if (!isThinkingLevel(params.value)) {
        throw RequestError.invalidParams(`Unknown thinking level: ${params.value}`);
      }

      if (!session.proc.setThinkingLevel) throw missingPiCapability("set_thinking_level");
      await session.proc.setThinkingLevel(params.value);

      void this.conn.sessionUpdate({
        sessionId: session.sessionId,
        update: {
          sessionUpdate: "current_mode_update",
          currentModeId: params.value,
        },
      });
    } else {
      throw RequestError.invalidParams(`Unknown config option: ${configId}`);
    }

    const configOptions = await emitConfigOptionsUpdate(this.conn, session.sessionId, session.proc);
    return { configOptions };
  }
}

async function buildStartupInfo(opts: {
  cwd: string;
  updateNotice: string | null;
  piVersion: string | null;
}): Promise<string> {
  const md: string[] = [];

  if (opts.piVersion) md.push(`pi v${opts.piVersion}`, "---", "");

  const agentDirs = startupInfoAgentDirs();
  const [context, skills, prompts, extensions, packages] = await Promise.all([
    projectContextFiles(opts.cwd),
    startupSkillFiles(opts.cwd),
    promptCommandNames(agentDirs.prompts),
    extensionFiles(agentDirs.extensions),
    settingsPackageItems(opts.cwd),
  ]);
  addStartupSection(md, "Context", context);
  addStartupSection(md, "Skills", skills);
  addStartupSection(md, "Prompts", prompts);
  addStartupSection(md, "Extensions", extensions.concat(packages));

  if (opts.updateNotice) md.push("---", opts.updateNotice, "");

  return md.join("\n").trim() + "\n";
}

function addStartupSection(md: string[], title: string, items: string[]): void {
  const cleaned = items.map((s) => s.trim()).filter(Boolean);
  if (!cleaned.length) return;

  md.push(`## ${title}`);
  for (const item of cleaned) md.push(`- ${item}`);
  md.push("");
}

async function removeSessionFile(sessionFile: string): Promise<void> {
  try {
    await unlink(sessionFile);
  } catch {
    return;
  }
}

async function projectContextFiles(cwd: string): Promise<string[]> {
  const contextPath = join(cwd, "AGENTS.md");
  try {
    await access(contextPath);
    return [contextPath];
  } catch {
    return [];
  }
}

async function startupSkillFiles(cwd: string): Promise<string[]> {
  const roots = [
    join(getAgentDir(), "skills"),
    join(process.env.HOME ?? "", ".agents", "skills"),
    join(cwd, ".pi", "skills"),
  ];
  const perRoot = await Promise.all(roots.map(skillFilesUnderRoot));
  return perRoot.flat();
}

async function skillFilesUnderRoot(root: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return [];
  }
  const [topLevel, nested] = await Promise.all([
    topLevelMarkdownFiles(root, names),
    nestedSkillManifests(root),
  ]);
  return topLevel.concat(nested);
}

async function isFileOrDirectory(path: string): Promise<"file" | "directory" | undefined> {
  try {
    const stats = await stat(path);
    if (stats.isFile()) return "file";
    return stats.isDirectory() ? "directory" : undefined;
  } catch {
    return undefined;
  }
}

async function readDirOrEmpty(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

async function topLevelMarkdownFiles(root: string, names: readonly string[]): Promise<string[]> {
  const files: string[] = [];
  for (const name of names) {
    const path = join(root, name);
    if (!name.toLowerCase().endsWith(".md")) continue;
    if ((await isFileOrDirectory(path)) === "file") files.push(path);
  }
  return files;
}

async function nestedSkillManifests(root: string): Promise<string[]> {
  const manifests: string[] = [];
  const stack: string[] = [root];
  for (let dir = stack.pop(); dir !== undefined; dir = stack.pop()) {
    for (const name of await readDirOrEmpty(dir)) {
      if (name === "node_modules" || name === ".git") continue;
      const path = join(dir, name);
      const kind = await isFileOrDirectory(path);
      if (kind === "directory") stack.push(path);
      else if (kind === "file" && name === "SKILL.md") manifests.push(path);
    }
  }
  return manifests;
}

async function promptCommandNames(promptsDir: string): Promise<string[]> {
  const names = await readDirOrEmpty(promptsDir);
  return names.filter((f) => f.endsWith(".md")).map((f) => `/${basename(f, ".md")}`);
}

async function extensionFiles(extDir: string): Promise<string[]> {
  const names = await readDirOrEmpty(extDir);
  return names.filter((f) => f.endsWith(".ts") || f.endsWith(".js")).map((f) => join(extDir, f));
}

async function settingsPackageItems(cwd: string): Promise<string[]> {
  const settingsPaths = [join(getAgentDir(), "settings.json"), join(cwd, ".pi", "settings.json")];
  const perFile = await Promise.all(settingsPaths.map(settingsPackagesFrom));
  return perFile.flat();
}

async function settingsPackagesFrom(settingsPath: string): Promise<string[]> {
  try {
    const settings: unknown = JSON.parse(await readFile(settingsPath, "utf-8"));
    return (arrayField(settings, "packages") ?? []).map(settingsPackageItem);
  } catch {
    return [];
  }
}

function settingsPackageItem(pkg: BoundaryValue): string {
  const s = boundaryText(pkg);
  return s.startsWith("npm:") ? `${s}\n  - index.ts` : s;
}
