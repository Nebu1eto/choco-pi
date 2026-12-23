import { access, readFile } from "node:fs/promises";
import type {
  CodingDialog,
  CodingMenu,
  CodingModel,
  CodingNotice,
  CodingQueue,
  CodingStatus,
  CodingView,
  CodingWork,
  DialogAnswer,
  MessageTiming,
  TranscriptRow,
} from "./coding-view.ts";
import { type RpcExit, type RpcLaunch, RpcProcess } from "./rpc-process.ts";
import {
  CommandsAnswer,
  EffortsAnswer,
  EntriesAnswer,
  ModelsAnswer,
  PromptAnswer,
  QueueAnswer,
  StateAnswer,
  extensionStatus,
  isTranscriptEvent,
  knownEntries,
  parseEntries,
  type RpcCommand,
  type RpcEntry,
  type RpcEvent,
  type RpcModel,
  type RpcUiResponse,
  type TranscriptEvent,
} from "./rpc-protocol.ts";
import { SessionFacts } from "./session-facts.ts";
import { Transcript } from "./transcript.ts";

const NOTICES_KEPT = 20;
const STREAM_MS = 100;
const START_MS = 120_000;
const NO_QUEUE: CodingQueue = { steering: [], followUp: [] };
export const NO_MENU: CodingMenu = { models: [], efforts: [], commands: [] };
const BUILTIN_COMMAND = /^\/(compact|name)(?:\s+(.*))?$/s;
const REPORT_COMMAND = /^\/(status|context|usage|quota)\b/;
const BUILTIN_COMMANDS: CodingMenu["commands"] = [
  { name: "compact", description: "Summarize earlier messages to free up context" },
  { name: "name", description: "Name this conversation" },
];
const HIDDEN_COMMANDS = new Set(["host-bridge", ...BUILTIN_COMMANDS.map(({ name }) => name)]);

export type CodingLink = {
  readonly folder: string;
  readonly sessionFile: string | null;
  readonly hasHistory: boolean;
  readonly running: boolean;
  readonly trusted: boolean;
};

export type CodingSessionOptions = {
  readonly link: CodingLink;
  readonly idleMs: number;
  launch(link: CodingLink): Promise<RpcLaunch>;
  save(link: CodingLink): Promise<void>;
  changed(): void;
  transcribed(): void;
  failed(error: Error): void;
};

type UiRequest = Extract<RpcEvent, { type: "extension_ui_request" }>;
type SessionEvent = Exclude<RpcEvent, TranscriptEvent>;
type DialogRequest = Exclude<UiRequest, { method: "notify" | "setStatus" }>;

function dialogOf(request: DialogRequest): CodingDialog {
  const { id, title } = request;
  if (request.method === "select") return { kind: "select", id, title, options: request.options };
  if (request.method === "confirm") return { kind: "confirm", id, title, message: request.message };
  if (request.method === "input")
    return { kind: "input", id, title, placeholder: request.placeholder ?? "" };
  return { kind: "editor", id, title, prefill: request.prefill ?? "" };
}

function promptOf(message: string, timing: MessageTiming): RpcCommand {
  if (timing === "now") return { type: "prompt", message };
  const streamingBehavior = timing === "steer" ? "steer" : "followUp";
  return { type: "prompt", message, streamingBehavior };
}

function responseOf(id: string, answer: DialogAnswer): RpcUiResponse {
  const response = { type: "extension_ui_response", id } as const;
  if (answer.kind === "value") return { ...response, value: answer.value };
  if (answer.kind === "confirmed") return { ...response, confirmed: answer.confirmed };
  return { ...response, cancelled: true };
}

function exitReason({ code, signal, stderr }: RpcExit): string {
  const how = signal ?? `status ${code ?? "unknown"}`;
  const last = stderr.split("\n").at(-1) ?? "";
  return last === "" ? `choco-pi ended (${how})` : `choco-pi ended (${how}): ${last}`;
}

function modelOf({ provider, id, name }: RpcModel): CodingModel {
  return { provider, id, name: name ?? id };
}

function quoted(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
}

async function isMissing(file: string): Promise<boolean> {
  try {
    await access(file);
    return false;
  } catch {
    return true;
  }
}

export class CodingSession {
  readonly #options: CodingSessionOptions;
  readonly #timeouts = new Map<string, NodeJS.Timeout>();
  #link: CodingLink;
  #status: CodingStatus = { kind: "stopped" };
  #process: RpcProcess | undefined;
  #refusal: string | undefined;
  readonly #transcript = new Transcript();
  #streamed: NodeJS.Timeout | undefined;
  readonly #facts = new SessionFacts();
  #model: CodingModel | null = null;
  #effort = "";
  #menu = NO_MENU;
  #asking = false;
  #reported = false;
  #compacting = false;
  #queue = NO_QUEUE;
  #unsent: readonly string[] = [];
  #dialogs: readonly CodingDialog[] = [];
  #notices: readonly CodingNotice[] = [];
  #nextNotice = 1;
  #sending = 0;
  #settled = 0;
  readonly #answered = new Set<string>();
  #answeredRows = 0;
  #concluded = false;
  #idle: NodeJS.Timeout | undefined;
  #turn: Promise<void> = Promise.resolve();
  #saved: Promise<void> = Promise.resolve();
  #ended = false;

  constructor(options: CodingSessionOptions) {
    this.#options = options;
    this.#link = options.link;
  }

  get view(): CodingView {
    return {
      folder: this.#link.folder,
      conversation: this.#link.sessionFile,
      ...this.#facts.view,
      proposal: null,
      model: this.#model,
      effort: this.#effort,
      compacting: this.#compacting,
      status: this.#status,
      interrupted: this.#link.running && this.#status.kind !== "running",
      background: this.#facts.working,
      queue: this.#queue,
      unsent: [...this.#unsent],
      dialogs: [...this.#dialogs],
      notices: [...this.#notices],
    };
  }

  get menu(): CodingMenu {
    return this.#menu;
  }

  get rows(): readonly TranscriptRow[] {
    return this.#transcript.rows;
  }

  answered(message: string): boolean {
    return this.#answered.has(message);
  }

  async readHistory(): Promise<void> {
    const { sessionFile, hasHistory } = this.#link;
    if (sessionFile === null || !hasHistory || this.#transcript.rows.length > 0) return;
    const text = await readFile(sessionFile, "utf8").catch(() => "");
    if (this.#process !== undefined || this.#transcript.rows.length > 0) return;
    const entries = parseEntries(text);
    this.#load(entries, entries.at(-1)?.id ?? null);
    this.#tell();
  }

  start(): Promise<void> {
    return this.#inTurn(() => this.#start());
  }

  stop(): Promise<void> {
    this.#cancelStart();
    return this.#inTurn(() => this.#stop());
  }

  restart(): Promise<void> {
    this.#cancelStart();
    return this.#inTurn(async () => {
      await this.#stop();
      await this.#start();
    });
  }

  async end(): Promise<void> {
    this.#ended = true;
    await this.stop();
    await this.#saved;
  }

  async send(text: string, timing: MessageTiming): Promise<void> {
    this.#sending += 1;
    this.#armIdle();
    try {
      await this.start();
      await (this.#builtin(text) ?? this.#prompt(text, timing));
    } finally {
      this.#sending -= 1;
      this.#armIdle();
    }
  }

  async setModel(provider: string, modelId: string): Promise<void> {
    await this.start();
    await this.#running().send({ type: "set_model", provider, modelId });
    await this.#refresh();
  }

  async setEffort(level: string): Promise<void> {
    await this.start();
    await this.#running().send({ type: "set_thinking_level", level });
    await this.#refresh();
  }

  async stopWork(kind: CodingWork["kind"], id: string): Promise<void> {
    if (!this.#facts.view.work.some((item) => item.kind === kind && item.id === id)) return;
    await this.#prompt(`/host-bridge stop ${kind} ${id}`, "now");
  }

  async trust(): Promise<void> {
    await this.#save({ trusted: true });
    await this.restart();
  }

  startNew(folder = this.#link.folder): Promise<void> {
    this.#cancelStart();
    return this.#inTurn(async () => {
      await this.#stop();
      const trusted = this.#link.trusted && folder === this.#link.folder;
      await this.#save({ folder, trusted, sessionFile: null, hasHistory: false, running: false });
      this.#load([], null);
      await this.#start();
    });
  }

  async handOff(): Promise<string> {
    if (this.#status.kind === "running") throw new Error("stop the run first");
    if (this.#facts.working > 0) throw new Error("background work is still running");
    await this.stop();
    const { command } = await this.#options.launch(this.#link);
    const { folder, sessionFile } = this.#link;
    const resume = sessionFile === null ? [] : ["--session", sessionFile];
    return `cd ${quoted(folder)} && ${[command, ...resume].map(quoted).join(" ")}`;
  }

  #builtin(text: string): Promise<void> | undefined {
    const [, name, rest = ""] = BUILTIN_COMMAND.exec(text.trim()) ?? [];
    if (name === "name" && rest !== "")
      return this.#command({ type: "set_session_name", name: rest });
    if (name !== "compact") return undefined;
    return this.#command(
      rest === "" ? { type: "compact" } : { type: "compact", customInstructions: rest },
    );
  }

  async #command(command: RpcCommand): Promise<void> {
    await this.#running().send(command);
  }

  async #prompt(text: string, timing: MessageTiming): Promise<void> {
    const settledBefore = this.#settled;
    this.#asking = REPORT_COMMAND.test(text);
    try {
      const { disposition } = await this.#running().request(promptOf(text, timing), PromptAnswer);
      if (disposition === "started" && this.#settled === settledBefore) this.#runs();
      if (disposition === "handled" && this.#process !== undefined) await this.#refresh();
    } finally {
      this.#asking = false;
      this.#reported = false;
    }
  }

  async #refresh(): Promise<void> {
    const process = this.#running();
    const state = await process.request({ type: "get_state" }, StateAnswer);
    if (this.#refusal !== undefined) throw new Error(this.#refusal);
    if (state.sessionFile === undefined) throw new Error("choco-pi did not name its session file");
    const [{ models }, { levels }, { commands }] = await Promise.all([
      process.request({ type: "get_available_models" }, ModelsAnswer),
      process.request({ type: "get_available_thinking_levels" }, EffortsAnswer),
      process.request({ type: "get_commands" }, CommandsAnswer),
    ]);
    this.#menu = {
      models: models.map(modelOf),
      efforts: levels,
      commands: [
        ...BUILTIN_COMMANDS,
        ...commands
          .filter(({ name }) => !HIDDEN_COMMANDS.has(name))
          .map(({ name, description }) => ({ name, description: description ?? "" })),
      ],
    };
    const { provider, id } = state.model ?? {};
    this.#model =
      this.#menu.models.find((model) => model.provider === provider && model.id === id) ?? null;
    this.#effort = state.thinkingLevel ?? "";
    if (state.sessionFile !== this.#link.sessionFile || this.#status.kind === "starting") {
      const { entries, leafId } = await process.request({ type: "get_entries" }, EntriesAnswer);
      this.#load(knownEntries(entries), leafId);
      const { sessionFile } = state;
      const isSwitch = this.#link.sessionFile !== null && sessionFile !== this.#link.sessionFile;
      const hasHistory = isSwitch ? this.#transcript.rows.length > 0 : this.#link.hasHistory;
      await this.#save({ sessionFile, hasHistory });
    }
    this.#tell();
  }

  #load(entries: readonly RpcEntry[], leaf: string | null): void {
    this.#transcript.load(entries, leaf);
    this.#answeredRows = this.#transcript.rows.length;
    this.#concluded = false;
    this.#facts.load(entries);
    this.#options.transcribed();
  }

  async interrupt(): Promise<CodingQueue> {
    const process = this.#running();
    const { steering, followUp } = await process.request({ type: "clear_queue" }, QueueAnswer);
    await process.send({ type: "abort" }).catch((cause: unknown) => {
      const why = cause instanceof Error ? cause.message : String(cause);
      this.#notify("error", `The run may not have stopped: ${why}`);
    });
    return { steering, followUp };
  }

  answer(id: string, answer: DialogAnswer): boolean {
    if (!this.#dialogs.some((dialog) => dialog.id === id)) return false;
    this.#running().respond(responseOf(id, answer));
    this.#forget(id);
    this.#tell();
    return true;
  }

  #running(): RpcProcess {
    if (this.#process === undefined) throw new Error("choco-pi is not running in this session");
    return this.#process;
  }

  #inTurn(work: () => Promise<void>): Promise<void> {
    const turn = this.#turn.then(work);
    this.#turn = turn.catch(() => undefined);
    return turn;
  }

  async #start(): Promise<void> {
    if (this.#process !== undefined) return;
    if (this.#ended) throw new Error("the session is closed");
    this.#refusal = undefined;
    this.#set({ kind: "starting" });
    try {
      await this.#open();
    } catch (cause) {
      const why = this.#problem ?? (cause instanceof Error ? cause.message : String(cause));
      this.#startFailed(why);
      await this.#closeProcess();
      throw new Error(this.#problem ?? why, { cause });
    }
  }

  #startFailed(why: string): void {
    const { kind } = this.#status;
    if (kind === "stopping") this.#set({ kind: "stopped" });
    else if (kind !== "stopped" && this.#problem === undefined) this.#set({ kind: "failed", why });
  }

  #cancelStart(): void {
    if (this.#status.kind !== "starting") return;
    this.#set({ kind: "stopping" });
    if (this.#process !== undefined) this.#report(this.#process.close(0));
  }

  async #open(): Promise<void> {
    const { sessionFile, hasHistory } = this.#link;
    if (sessionFile !== null && hasHistory && (await isMissing(sessionFile)))
      throw new Error(`the choco-pi session file is gone: ${sessionFile}`);
    const launch = await this.#options.launch(this.#link);
    if (this.#status.kind !== "starting") throw new Error("the start was stopped");
    const process = new RpcProcess(launch, {
      event: (event) => {
        this.#event(event);
      },
      exited: (exit) => {
        this.#exited(exit);
      },
    });
    this.#process = process;
    const late = setTimeout(() => {
      this.#set({ kind: "failed", why: "choco-pi did not start within 2 minutes" });
      this.#report(process.close(0));
    }, START_MS);
    try {
      await this.#refresh();
    } finally {
      clearTimeout(late);
    }
    if (this.#status.kind === "starting") this.#set({ kind: "ready" });
  }

  get #problem(): string | undefined {
    const status = this.#status;
    return status.kind === "refused" || status.kind === "failed" ? status.why : undefined;
  }

  async #stop(): Promise<void> {
    if (this.#process === undefined) return;
    this.#set({ kind: "stopping" });
    await this.#closeProcess();
  }

  async #closeProcess(): Promise<void> {
    await this.#process?.close();
  }

  #exited(exit: RpcExit): void {
    const isWanted =
      this.#status.kind === "stopping" || (exit.code === 0 && this.#status.kind !== "starting");
    this.#process = undefined;
    this.#facts.stopped();
    this.#compacting = false;
    this.#transcript.settle();
    this.#transcribed();
    this.#unsent = [...this.#unsent, ...this.#queue.steering, ...this.#queue.followUp];
    this.#queue = NO_QUEUE;
    for (const { id } of this.#dialogs) this.#forget(id);
    if (this.#refusal !== undefined) this.#set({ kind: "refused", why: this.#refusal });
    else if (isWanted) this.#set({ kind: "stopped" });
    else if (this.#problem === undefined) this.#set({ kind: "failed", why: exitReason(exit) });
    else this.#tell();
  }

  takeUnsent(): readonly string[] {
    const unsent = this.#unsent;
    this.#unsent = [];
    this.#tell();
    return unsent;
  }

  #event(event: RpcEvent): void {
    if (isTranscriptEvent(event)) this.#transcribe(event);
    else this.#sessionEvent(event);
  }

  #transcribe(event: TranscriptEvent): void {
    if (event.type === "message_start" && event.message.role === "user" && this.#concluded)
      this.#conclude(true);
    if (event.type === "message_end" && event.message.role === "assistant")
      this.#concluded = event.message.stopReason === "stop";
    this.#transcript.apply(event);
    if (event.type === "compaction_start" || event.type === "compaction_end") {
      this.#compacting = event.type === "compaction_start";
      this.#tell();
    }
    if (event.type === "message_update" || event.type === "tool_execution_update")
      this.#streamed ??= setTimeout(() => {
        this.#transcribed();
      }, STREAM_MS);
    else this.#transcribed();
  }

  #transcribed(): void {
    clearTimeout(this.#streamed);
    this.#streamed = undefined;
    this.#options.transcribed();
  }

  #conclude(isAnswered: boolean): void {
    const { rows } = this.#transcript;
    if (isAnswered)
      for (const { kind, text } of rows.slice(this.#answeredRows))
        if (kind === "user") this.#answered.add(text);
    this.#answeredRows = rows.length;
    this.#concluded = false;
  }

  #sessionEvent(event: SessionEvent): void {
    if (event.type === "agent_start") {
      this.#runs();
    } else if (event.type === "agent_settled") {
      this.#settled += 1;
      this.#transcript.settle();
      this.#conclude(event.aborted !== true);
      this.#transcribed();
      if (this.#status.kind !== "stopping") this.#keep({ running: false });
      this.#progress({ kind: "ready" });
    } else if (event.type === "entry_appended") {
      for (const entry of knownEntries([event.entry])) this.#facts.entry(entry);
      this.#tell();
    } else if (event.type === "queue_update") {
      if (this.#status.kind === "stopping") return;
      this.#queue = { steering: event.steering, followUp: event.followUp };
      this.#tell();
    } else if (event.method === "notify") {
      if (this.#reported) this.#reported = false;
      else this.#notify(event.notifyType ?? "info", event.message);
    } else if (event.method === "setStatus") {
      this.#extensionStatus(event.statusKey, event.statusText);
    } else {
      this.#ask(event);
    }
  }

  #runs(): void {
    if (this.#process === undefined || this.#status.kind === "running") return;
    this.#keep({ running: true, hasHistory: true });
    this.#progress({ kind: "running" });
  }

  #progress(status: CodingStatus): void {
    if (this.#status.kind !== "stopping") this.#set(status);
  }

  #ask(request: DialogRequest): void {
    this.#dialogs = [...this.#dialogs, dialogOf(request)];
    if (request.timeout !== undefined) {
      const expire = setTimeout(() => {
        this.#forget(request.id);
        this.#tell();
      }, request.timeout);
      this.#timeouts.set(request.id, expire);
    }
    this.#tell();
  }

  #notify(level: CodingNotice["level"], text: string): void {
    const notice = { id: this.#nextNotice++, level, text };
    this.#notices = [...this.#notices, notice].slice(-NOTICES_KEPT);
    this.#tell();
  }

  #extensionStatus(key: string, text: string | undefined): void {
    const status = extensionStatus(key, text);
    if (status.kind === "locked") this.#refusal = status.why;
    this.#reported = this.#facts.status(status, this.#asking);
    this.#tell();
  }

  #forget(id: string): void {
    clearTimeout(this.#timeouts.get(id));
    this.#timeouts.delete(id);
    this.#dialogs = this.#dialogs.filter((dialog) => dialog.id !== id);
  }

  #set(status: CodingStatus): void {
    this.#status = status;
    this.#tell();
  }

  #tell(): void {
    this.#armIdle();
    this.#options.changed();
  }

  #save(change: Partial<CodingLink>): Promise<void> {
    this.#link = { ...this.#link, ...change };
    const link = this.#link;
    const saved = this.#saved.then(() => this.#options.save(link));
    this.#saved = saved.catch(() => undefined);
    return saved;
  }

  #keep(change: Partial<CodingLink>): void {
    this.#report(this.#save(change));
  }

  #report(work: Promise<void>): void {
    work.catch((cause: unknown) => {
      this.#options.failed(cause instanceof Error ? cause : new Error(String(cause)));
    });
  }

  #isIdle(): boolean {
    return (
      this.#status.kind === "ready" &&
      this.#sending === 0 &&
      !this.#compacting &&
      this.#facts.working === 0 &&
      this.#dialogs.length === 0
    );
  }

  #armIdle(): void {
    clearTimeout(this.#idle);
    if (!this.#isIdle()) return;
    this.#idle = setTimeout(() => {
      this.#report(
        this.#inTurn(async () => {
          if (this.#isIdle()) await this.#stop();
        }),
      );
    }, this.#options.idleMs);
    this.#idle.unref();
  }
}
