import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import {
  type CustomEntry,
  type Extension,
  type ExtensionContext,
  hasTrustRequiringProjectResources,
  ProjectTrustStore,
} from "@earendil-works/pi-coding-agent";
import chocoPiHooks from "../src/extension.ts";
import type { JsonObject } from "../src/types.ts";
import { createHostFixtures, loadTestExtension } from "./host-fixtures.ts";

const TRUST_SLOT = Symbol.for("choco-pi-hooks:project-trust");
const SUBAGENTS_MANAGER_KEY = Symbol.for("pi-subagents:manager");
const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "CHOCO_PI_HOME", "CHOCO_PI_STANDALONE"] as const;

export interface TrustSandbox {
  root: string;
  home: string;
  agentDir: string;
  cwd: string;
  store: ProjectTrustStore;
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
  process.argv = previousArgv.slice(0, 2);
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
  command(args: string): Promise<void>;
  shutdown(): Promise<void>;
}

export async function trustSession(options: SessionOptions): Promise<TrustSession> {
  const { cwd, mode = "rpc", sessionId = "root" } = options;
  const host = createHostFixtures(cwd);
  const notices: string[] = [];
  const prompts: string[] = [];
  const selections: string[][] = [];
  const { extension } = await loadTestExtension(chocoPiHooks, {}, cwd);
  const marker: CustomEntry = {
    type: "custom",
    id: "marker",
    parentId: null,
    timestamp: "",
    customType: "choco-pi:subagent",
    data: { parentSessionId: options.parentSessionId, agentId: sessionId, agentType: "general" },
  };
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
  const session: TrustSession = {
    extension,
    notices,
    prompts,
    selections,
    start: (reason = options.reason ?? "startup") => emit("session_start", { reason }),
    toolCall: () =>
      emit("tool_call", { toolName: "read", toolCallId: "call", input: { path: "x" } }),
    command: async (args) => {
      const command = extension.commands.get("hooks");
      assert.ok(command);
      await command.handler(args, host.makeCommandContext(overrides));
    },
    shutdown: async () => {
      if (openSessions.delete(session)) await emit("session_shutdown", { reason: "quit" });
    },
  };
  openSessions.add(session);
  return session;
}

function hostDecision(cwd: string): boolean {
  const flag = process.argv.findLast((argument) => /^(?:--(?:no-)?approve|-n?a)$/.test(argument));
  if (flag) return flag === "--approve" || flag === "-a";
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
