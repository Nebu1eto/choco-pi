import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import {
  createEventBus,
  type CustomEntry,
  type Extension,
  type ExtensionContext,
  getPackageDir,
  hasTrustRequiringProjectResources,
  parseArgs,
  ProjectTrustStore,
} from "@earendil-works/pi-coding-agent";
import chocoPiHooks from "../src/extension.ts";
import type { JsonObject } from "../src/types.ts";
import { createHostFixtures, loadTestExtension } from "./host-fixtures.ts";

const TRUST_SLOT = Symbol.for("choco-pi-hooks:project-trust");
const SUBAGENTS_MANAGER_KEY = Symbol.for("pi-subagents:manager");
const PI_CLI = path.join(getPackageDir(), "dist", "bundle", "cli.js");
const STALE_CONTEXT =
  "This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload(). For newSession, fork, and switchSession, move post-replacement work into withSession and use the ctx passed to withSession. For reload, do not use the old ctx after await ctx.reload().";
const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "CHOCO_PI_HOME", "CHOCO_PI_STANDALONE"] as const;

export interface TrustSandbox {
  root: string;
  home: string;
  agentDir: string;
  cwd: string;
  store: ProjectTrustStore;
  folder(name: string): Promise<string>;
  writeProject(file: string, settings: JsonObject): Promise<void>;
  writeAgentSettings(settings: JsonObject): Promise<void>;
  hook(marker: string): JsonObject;
  ran(): Promise<string[]>;
}

const openSessions = new Set<TrustSession>();

export async function trustSandbox(t: TestContext): Promise<TrustSandbox> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "hooks-trust-")));
  const previousEnv = ENV_KEYS.map((key) => [key, process.env[key]] as const);
  const previousArgv = process.argv;
  const home = path.join(root, "home");
  const agentDir = path.join(root, "agent");
  const cwd = path.join(root, "clone");
  const log = path.join(root, "ran.log");
  await Promise.all([home, agentDir, cwd].map((directory) => mkdir(directory)));
  await writeFile(log, "");
  process.env.HOME = home;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  delete process.env.CHOCO_PI_HOME;
  delete process.env.CHOCO_PI_STANDALONE;
  process.argv = [process.execPath, PI_CLI];
  Reflect.deleteProperty(globalThis, TRUST_SLOT);
  t.after(async () => {
    await Promise.all([...openSessions].map((session) => session.shutdown()));
    process.argv = previousArgv;
    Reflect.deleteProperty(globalThis, TRUST_SLOT);
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  const write = async (file: string, settings: JsonObject) => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(settings));
  };
  const hook = (marker: string): JsonObject => {
    const handler = { hooks: [{ type: "command", command: `echo ${marker} >> '${log}'` }] };
    return { SessionStart: [handler], PreToolUse: [handler] };
  };
  return {
    root,
    home,
    agentDir,
    cwd,
    store: new ProjectTrustStore(agentDir),
    folder: async (name) => {
      const directory = path.join(root, name);
      await write(path.join(directory, ".claude", "settings.json"), { hooks: hook("project") });
      return directory;
    },
    writeProject: (file, settings) => write(path.join(cwd, file), settings),
    writeAgentSettings: (settings) => write(path.join(agentDir, "settings.json"), settings),
    hook,
    ran: async () => {
      const lines = (await readFile(log, "utf8")).split("\n").filter(Boolean);
      await writeFile(log, "");
      return lines.sort();
    },
  };
}

export interface SessionOptions {
  cwd: string;
  mode?: ExtensionContext["mode"];
  hostTrusted?: boolean;
  reason?: string;
  sessionId?: string;
  parentSessionId?: string;
  signal?: AbortSignal;
  answer?: (options: string[]) => string | undefined;
}

export interface TrustSession {
  extension: Extension;
  notices: string[];
  prompts: string[];
  selections: string[][];
  start(reason?: string): Promise<void>;
  toolCall(): Promise<void>;
  agentCall(input: JsonObject): Promise<void>;
  agentCallEnds(): Promise<void>;
  removeWorktree(path: string): void;
  command(args: string, onTrustRead?: () => void): Promise<void>;
  expireCommands(): void;
  shutdown(): Promise<void>;
}

function subagentMarker(parentSessionId: string | undefined, agentId: string): CustomEntry {
  return {
    type: "custom",
    id: "marker",
    parentId: null,
    timestamp: "",
    customType: "choco-pi:subagent",
    data: { parentSessionId, agentId, agentType: "general" },
  };
}

export async function trustSession(options: SessionOptions): Promise<TrustSession> {
  const { cwd, mode = "rpc", sessionId = "root" } = options;
  const host = createHostFixtures(cwd);
  const notices: string[] = [];
  const prompts: string[] = [];
  const selections: string[][] = [];
  const events = createEventBus();
  const { extension } = await loadTestExtension(chocoPiHooks, { events }, cwd);
  const marker = subagentMarker(options.parentSessionId, sessionId);
  const hostTrusted = options.hostTrusted ?? hostDecision(cwd);
  const overrides = {
    cwd,
    mode,
    hasUI: mode === "tui" || mode === "rpc",
    isProjectTrusted: () => hostTrusted,
    signal: options.signal,
    ui: host.makeUi({
      notify: (message) => {
        notices.push(message);
      },
      select: (title, choices) => {
        prompts.push(title);
        selections.push(choices);
        return Promise.resolve(options.answer?.(choices));
      },
    }),
    sessionManager: host.makeSessionManager({
      getSessionId: () => sessionId,
      getSessionFile: () => undefined,
      getSessionName: () => undefined,
      getEntries: () => (options.parentSessionId ? [marker] : []),
    }),
  };
  const ctx = host.makeContext(overrides);
  const emit = async (event: string, payload: JsonObject) => {
    for (const handler of extension.handlers.get(event) ?? []) await handler(payload, ctx);
  };
  let commandsExpired = false;
  const session: TrustSession = {
    extension,
    notices,
    prompts,
    selections,
    start: (reason = options.reason ?? "startup") => emit("session_start", { reason }),
    toolCall: () =>
      emit("tool_call", { toolName: "read", toolCallId: "call", input: { path: "x" } }),
    agentCall: (input) => emit("tool_call", { toolName: "Agent", toolCallId: "agent", input }),
    agentCallEnds: () => emit("tool_execution_end", { toolName: "Agent", toolCallId: "agent" }),
    removeWorktree: (directory) => {
      events.emit("subagents:worktree-remove", { path: directory, claim: ignore, done: ignore });
    },
    expireCommands: () => {
      commandsExpired = true;
    },
    command: async (args, onTrustRead) => {
      const command = extension.commands.get("hooks");
      assert.ok(command);
      const isProjectTrusted = () => {
        onTrustRead?.();
        return hostTrusted;
      };
      const commandOverrides = Object.defineProperties(
        { ...overrides, isProjectTrusted },
        expiringCwd(cwd, () => commandsExpired),
      );
      await command.handler(args, host.makeCommandContext(commandOverrides));
    },
    shutdown: async () => {
      if (openSessions.delete(session)) await emit("session_shutdown", { reason: "quit" });
    },
  };
  openSessions.add(session);
  return session;
}

const ignore = () => undefined;

function expiringCwd(cwd: string, expired: () => boolean): PropertyDescriptorMap {
  const get = () => {
    if (expired()) throw new Error(STALE_CONTEXT);
    return cwd;
  };
  return { cwd: { get, enumerable: true, configurable: true } };
}

function hostDecision(cwd: string): boolean {
  const flag = parseArgs(process.argv.slice(2)).projectTrustOverride;
  if (flag !== undefined) return flag;
  const agentDir = process.env.PI_CODING_AGENT_DIR ?? "";
  return new ProjectTrustStore(agentDir).get(cwd) ?? !hasTrustRequiringProjectResources(cwd);
}

export function registerChildren(t: TestContext, ...ids: string[]): void {
  Object.defineProperty(globalThis, SUBAGENTS_MANAGER_KEY, {
    configurable: true,
    value: { isChildSessionId: (id: string) => ids.includes(id) },
  });
  t.after(() => Reflect.deleteProperty(globalThis, SUBAGENTS_MANAGER_KEY));
}

export async function childFires(
  sandbox: TrustSandbox,
  cwd: string,
  parentSessionId = "root",
): Promise<string[]> {
  await sandbox.ran();
  const child = await trustSession({
    cwd,
    mode: "print",
    sessionId: "child",
    parentSessionId,
    hostTrusted: true,
  });
  await child.start();
  await child.toolCall();
  await child.shutdown();
  assert.deepEqual([child.prompts, child.notices], [[], []]);
  return sandbox.ran();
}
