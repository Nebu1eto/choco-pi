import fs from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import {
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
  type SessionStartEvent,
  type SessionTreeEvent,
  type ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import { findAgentsFiles } from "./agents-chain.ts";
import {
  type AgentsFileEntry,
  type AgentsFileSource,
  appendAgentsContext,
  capFileContent,
  capTotalAppendixSize,
  type ForeignAgentsFile,
  MAX_FILE_CHARS,
} from "./appendix.ts";
import {
  contentRootForTarget,
  findSessionRoot,
  isInsideRoot,
  pathExists,
  realpathOrSelf,
  resolvePath,
} from "./paths.ts";
import { type AgentsMdSettings, readAgentsMdSettings } from "./settings.ts";
import { isDiscoveryShellCommand, shellTargets } from "./shell-targets.ts";
import {
  codeModeDiscoveryEvents,
  type DiscoveryToolResultEvent,
  type ToolContent,
} from "./tool-events.ts";

const PATH_DISCOVERY_TOOLS = new Set(["grep", "find", "ls"]);
const SHELL_TOOLS = new Set(["bash", "exec", "exec_command", "shell"]);
const MAX_OUTPUT_SCAN_LINES = 250;

interface FailedRead {
  agentsPath: string;
  error: Error;
}

interface AgentsMdAutoloadDependencies {
  readFile?: (filePath: string) => Promise<string>;
  loadSettings?: () => Promise<AgentsMdSettings>;
}

interface SessionScope {
  sessionRoot: string;
  trustedRoots: string[];
  cwdAgentsRealPath: string;
}

interface AllowedAgentsFile {
  displayPath: string;
  source: AgentsFileSource;
}

interface TargetAgents {
  allowed: Map<string, AllowedAgentsFile>;
  foreign: string[];
}

export interface AgentsMdSessionStats {
  cwd: string;
  injectedFiles: number;
  injectedChars: number;
  foreignPointers: number;
}

export const SESSION_STATS_EVENT = "choco-pi-agents-md:session-stats";

function defaultLoadSettings(): Promise<AgentsMdSettings> {
  return readAgentsMdSettings(getAgentDir());
}

async function loadSessionScope(
  cwd: string,
  loadSettings: () => Promise<AgentsMdSettings>,
): Promise<SessionScope> {
  const sessionRoot = await findSessionRoot(cwd);
  let configured: string[] = [];
  try {
    configured = (await loadSettings()).trustedRoots;
  } catch {
    configured = [];
  }
  const trustedRoots = await Promise.all(configured.map((root) => realpathOrSelf(root)));
  const cwdAgentsRealPath = await realpathOrSelf(path.join(cwd, "AGENTS.md"));
  return { sessionRoot, trustedRoots, cwdAgentsRealPath };
}

async function isDirectory(targetPath: string): Promise<boolean> {
  try {
    return (await stat(targetPath)).isDirectory();
  } catch {
    return false;
  }
}
type ReadAgentsFile = (filePath: string) => Promise<string>;
type LoadSettings = () => Promise<AgentsMdSettings>;
type AppendedContent = ReturnType<typeof appendAgentsContext>;

interface ToolResultSnapshot {
  generation: number;
  baseCwd: string;
  rootAgentsPath: string;
  scopePromise: Promise<SessionScope> | undefined;
}

interface LoadedAgentsContext {
  appendixFiles: AgentsFileEntry[];
  failedFiles: FailedRead[];
  pointers: ForeignAgentsFile[];
}

function relativePath(absolutePath: string, baseCwd: string): string {
  const relative = baseCwd ? path.relative(baseCwd, absolutePath) : absolutePath;
  return (relative || absolutePath).replaceAll("\\", "/");
}

function outputPathCandidate(line: string, toolName: string): string | undefined {
  if (toolName !== "grep") return line;
  const match = /^(.+?):\d+(?::\d+)?:/.exec(line);
  return match?.[1] ?? line.split(":", 1)[0] ?? line;
}

function looksPathLike(value: string | undefined): value is string {
  return value !== undefined && value.length > 0 && !value.includes("\0") && !value.startsWith("<");
}

async function pathsFromToolText(
  content: ToolContent[],
  base: string,
  toolName: string,
): Promise<string[]> {
  const candidates = content.flatMap((item) => {
    if (item.type !== "text" || !item.text) return [];
    return item.text
      .split(/\r?\n/)
      .slice(0, MAX_OUTPUT_SCAN_LINES)
      .map((line) => outputPathCandidate(line.trim(), toolName))
      .filter(looksPathLike)
      .map((line) => resolvePath(line, base));
  });
  const present = await Promise.all(candidates.map(pathExists));
  return candidates.filter((_, index) => present[index]);
}

async function targetsForEvent(
  event: DiscoveryToolResultEvent,
  baseCwd: string,
): Promise<string[]> {
  const input = event.input;
  const workdir = input.workdir ?? input.cwd ?? input.working_directory;
  const eventCwd = workdir !== undefined ? resolvePath(workdir, baseCwd) : baseCwd;
  const pathInput = input.path;

  if (event.toolName === "read") {
    return [pathInput ? resolvePath(pathInput, eventCwd) : eventCwd];
  }
  if (PATH_DISCOVERY_TOOLS.has(event.toolName)) {
    const base = pathInput ? resolvePath(pathInput, eventCwd) : eventCwd;
    return [base].concat(await pathsFromToolText(event.content, base, event.toolName));
  }
  if (SHELL_TOOLS.has(event.toolName)) {
    const command = input.command ?? input.cmd;
    if (!command || !isDiscoveryShellCommand(command)) return [];
    return shellTargets(command, eventCwd);
  }
  return [];
}

function isAgentsFile(target: string): boolean {
  return path.basename(target) === "AGENTS.md";
}

function printableAgentsFiles(
  events: DiscoveryToolResultEvent[],
  targetLists: string[][],
): string[] {
  return events.flatMap(({ toolName }, index) =>
    toolName === "read" || SHELL_TOOLS.has(toolName)
      ? (targetLists[index] ?? []).filter(isAgentsFile)
      : [],
  );
}

function sourceFor(scope: SessionScope, absolutePath: string): AgentsFileSource | undefined {
  if (isInsideRoot(scope.sessionRoot, absolutePath)) return "project";
  if (scope.trustedRoots.some((root) => isInsideRoot(root, absolutePath))) return "trusted-root";
  return undefined;
}

function loadedContextLabel(appendixFiles: AgentsFileEntry[]): string {
  if (appendixFiles.length === 1) return `Loaded AGENTS.md context: ${appendixFiles[0]?.path}`;
  return `Loaded AGENTS.md context (${appendixFiles.length} files)`;
}

function notifyLoadedContext(
  ui: Pick<ExtensionContext["ui"], "notify">,
  { failedFiles, appendixFiles }: LoadedAgentsContext,
): void {
  for (const failed of failedFiles) {
    ui.notify(`Failed to load ${failed.agentsPath}: ${failed.error.message}`, "warning");
  }
  if (appendixFiles.length) ui.notify(loadedContextLabel(appendixFiles), "info");
}

class AgentsMdAutoload {
  private readonly pi: ExtensionAPI;
  private readonly readFile: ReadAgentsFile;
  private readonly loadSettings: LoadSettings;
  private readonly loadedAgents = new Set<string>();
  private currentCwd = "";
  private cwdAgentsPath = "";
  private sessionGeneration = 0;
  private sessionScope: Promise<SessionScope> | undefined;
  private stats: AgentsMdSessionStats | undefined;

  constructor(pi: ExtensionAPI, readFile: ReadAgentsFile, loadSettings: LoadSettings) {
    this.pi = pi;
    this.readFile = readFile;
    this.loadSettings = loadSettings;
  }

  private emitStats(): void {
    if (this.stats) this.pi.events?.emit(SESSION_STATS_EVENT, { ...this.stats });
    this.stats = undefined;
  }

  private isStale(generation: number): boolean {
    return generation !== this.sessionGeneration;
  }

  resetSession(cwd: string, newSession: boolean): void {
    this.sessionGeneration += 1;
    this.currentCwd = resolvePath(cwd, process.cwd());
    this.cwdAgentsPath = path.join(this.currentCwd, "AGENTS.md");
    this.loadedAgents.clear();
    this.loadedAgents.add(this.cwdAgentsPath);
    const scopeCwd = this.currentCwd;
    this.sessionScope = loadSessionScope(scopeCwd, this.loadSettings).catch(() => ({
      sessionRoot: scopeCwd,
      trustedRoots: [],
      cwdAgentsRealPath: path.join(scopeCwd, "AGENTS.md"),
    }));
    if (newSession || !this.stats) {
      this.emitStats();
      this.stats = { cwd: this.currentCwd, injectedFiles: 0, injectedChars: 0, foreignPointers: 0 };
    }
  }

  invalidateSession(): void {
    this.sessionGeneration += 1;
    this.emitStats();
    this.currentCwd = "";
    this.cwdAgentsPath = "";
    this.sessionScope = undefined;
    this.loadedAgents.clear();
  }

  private ensureSession(cwd: string): void {
    if (!this.currentCwd) this.resetSession(cwd, false);
  }

  private async markDeliveredAgents(
    agentsPaths: string[],
    content: ToolContent[],
    generation: number,
  ): Promise<void> {
    const deliveredText = content.map((item) => item.text ?? "").join("\n");
    for (const agentsPath of new Set(agentsPaths)) {
      if (this.loadedAgents.has(agentsPath)) continue;
      let guidance: string;
      try {
        guidance = await this.readFile(agentsPath);
      } catch {
        continue;
      }
      if (this.isStale(generation)) return;
      if (deliveredText.includes(guidance.slice(0, MAX_FILE_CHARS).trim())) {
        this.loadedAgents.add(agentsPath);
      }
    }
  }

  private async agentsForTargets(
    targets: string[],
    rootAgentsPath: string,
    scope: SessionScope,
    generation: number,
  ): Promise<TargetAgents | undefined> {
    const allowed = new Map<string, AllowedAgentsFile>();
    const foreign = new Set<string>();
    for (const target of targets) {
      if (isAgentsFile(target)) continue;
      const searchRoot = contentRootForTarget(target);
      if (!searchRoot) continue;
      const targetIsDirectory = await isDirectory(target);
      if (this.isStale(generation)) return undefined;
      const probe = targetIsDirectory ? path.join(target, "__probe__") : target;
      const targetAllowed = sourceFor(scope, target) !== undefined;
      for (const file of findAgentsFiles(probe, searchRoot, rootAgentsPath)) {
        const realFile = await realpathOrSelf(file);
        if (this.isStale(generation)) return undefined;
        if (realFile === scope.cwdAgentsRealPath) continue;
        const source = sourceFor(scope, realFile);
        if (!source) foreign.add(realFile);
        else if (targetAllowed && !allowed.has(realFile)) {
          allowed.set(realFile, { displayPath: file, source });
        }
      }
    }
    return { allowed, foreign: [...foreign] };
  }

  private async readAppendixFiles(
    agentFiles: Map<string, AllowedAgentsFile>,
    generation: number,
    baseCwd: string,
  ): Promise<{ appendixFiles: AgentsFileEntry[]; failedFiles: FailedRead[] } | undefined> {
    const pendingFiles: { agentsPath: string; entry: AgentsFileEntry }[] = [];
    const failedFiles: FailedRead[] = [];
    for (const [agentsPath, { displayPath, source }] of agentFiles) {
      if (this.loadedAgents.has(agentsPath)) continue;
      try {
        const content = await this.readFile(agentsPath);
        if (this.isStale(generation)) return undefined;
        if (this.loadedAgents.has(agentsPath)) continue;
        pendingFiles.push({
          agentsPath,
          entry: {
            path: relativePath(displayPath, baseCwd),
            content: capFileContent(content),
            source,
          },
        });
      } catch (error) {
        if (this.isStale(generation)) return undefined;
        if (error instanceof Error) failedFiles.push({ agentsPath, error });
      }
    }
    const appendixFiles = capTotalAppendixSize(pendingFiles.map(({ entry }) => entry));
    const keptEntries = new Set(appendixFiles);
    if (this.isStale(generation)) return undefined;
    for (const { agentsPath, entry } of pendingFiles) {
      if (keptEntries.has(entry)) this.loadedAgents.add(agentsPath);
    }
    return { appendixFiles, failedFiles };
  }

  private async foreignPointers(
    foreignFiles: string[],
    generation: number,
  ): Promise<ForeignAgentsFile[] | undefined> {
    const pointers: ForeignAgentsFile[] = [];
    for (const agentsPath of foreignFiles) {
      if (this.loadedAgents.has(agentsPath)) continue;
      let bytes: number;
      try {
        bytes = (await stat(agentsPath)).size;
      } catch {
        if (this.isStale(generation)) return undefined;
        continue;
      }
      if (this.isStale(generation)) return undefined;
      if (this.loadedAgents.has(agentsPath)) continue;
      this.loadedAgents.add(agentsPath);
      pointers.push({ path: agentsPath, bytes });
    }
    return pointers;
  }

  private async loadContextFor(
    event: ToolResultEvent,
    snapshot: ToolResultSnapshot,
  ): Promise<LoadedAgentsContext | undefined> {
    const { generation, baseCwd, scopePromise } = snapshot;
    const discoveryEvents = codeModeDiscoveryEvents(event);
    if (event.isError) discoveryEvents.shift();
    if (!discoveryEvents.length || !scopePromise) return undefined;
    const targetLists = await Promise.all(
      discoveryEvents.map((discoveryEvent) => targetsForEvent(discoveryEvent, baseCwd)),
    );
    if (this.isStale(generation)) return undefined;
    const targets = targetLists.flat();
    if (!targets.length) return undefined;

    await this.markDeliveredAgents(
      printableAgentsFiles(discoveryEvents, targetLists),
      event.content,
      generation,
    );
    const scope = await scopePromise;
    if (this.isStale(generation)) return undefined;
    const targetAgents = await this.agentsForTargets(
      targets,
      snapshot.rootAgentsPath,
      scope,
      generation,
    );
    if (this.isStale(generation) || !targetAgents) return undefined;
    const { allowed, foreign } = targetAgents;
    if (!allowed.size && !foreign.length) return undefined;

    const readResult = await this.readAppendixFiles(allowed, generation, baseCwd);
    if (this.isStale(generation) || !readResult) return undefined;
    const pointers = await this.foreignPointers(foreign, generation);
    if (this.isStale(generation) || !pointers) return undefined;
    return { ...readResult, pointers };
  }

  private emitInstructionsLoaded(appendixFiles: AgentsFileEntry[], baseCwd: string): void {
    for (const file of appendixFiles) {
      this.pi.events?.emit("choco-pi-hooks:instructions-loaded", {
        filePath: resolvePath(file.path, baseCwd),
        memoryType: "Project",
        loadReason: "nested_traversal",
      });
    }
  }

  private recordInjection(injected: AppendedContent, loaded: LoadedAgentsContext): void {
    const stats = this.stats;
    if (!stats) return;
    stats.injectedFiles += loaded.appendixFiles.length;
    stats.foreignPointers += loaded.pointers.length;
    for (const item of injected) {
      if (item.type === "text") stats.injectedChars += item.text.length;
    }
  }

  async handleToolResult(
    event: ToolResultEvent,
    ctx: ExtensionContext,
  ): Promise<{ content: AppendedContent } | undefined> {
    this.ensureSession(ctx.cwd);
    const snapshot: ToolResultSnapshot = {
      generation: this.sessionGeneration,
      baseCwd: this.currentCwd,
      rootAgentsPath: this.cwdAgentsPath,
      scopePromise: this.sessionScope,
    };
    const loaded = await this.loadContextFor(event, snapshot);
    if (!loaded || this.isStale(snapshot.generation)) return undefined;
    if (ctx.hasUI) notifyLoadedContext(ctx.ui, loaded);
    if (!loaded.appendixFiles.length && !loaded.pointers.length) return undefined;
    this.emitInstructionsLoaded(loaded.appendixFiles, snapshot.baseCwd);
    const content = appendAgentsContext(event.content, loaded.appendixFiles, loaded.pointers);
    this.recordInjection(content.slice(event.content.length), loaded);
    return { content };
  }
}

export function registerAgentsMdAutoload(
  pi: ExtensionAPI,
  dependencies: AgentsMdAutoloadDependencies = {},
): void {
  const readFile =
    dependencies.readFile ?? ((filePath: string) => fs.promises.readFile(filePath, "utf-8"));
  const autoload = new AgentsMdAutoload(
    pi,
    readFile,
    dependencies.loadSettings ?? defaultLoadSettings,
  );
  const handleSessionChange = (
    event: SessionStartEvent | SessionTreeEvent,
    ctx: { cwd: string },
  ): void => {
    autoload.resetSession(ctx.cwd, event.type === "session_start");
  };
  pi.on("session_start", handleSessionChange);
  pi.on("session_tree", handleSessionChange);
  pi.on("session_shutdown", () => {
    autoload.invalidateSession();
  });
  pi.on("tool_result", (event, ctx) => autoload.handleToolResult(event, ctx));
}
