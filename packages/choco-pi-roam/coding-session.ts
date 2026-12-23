import { access, readFile } from "node:fs/promises";
import type {
  CodingDialog,
  CodingNotice,
  CodingQueue,
  CodingStatus,
  CodingView,
  DialogAnswer,
  MessageTiming,
  TranscriptRow,
} from "./coding-view.ts";
import { type RpcExit, type RpcLaunch, RpcProcess } from "./rpc-process.ts";
import {
  EntriesAnswer,
  extensionStatus,
  isTranscriptEvent,
  knownEntries,
  ModelsAnswer,
  parseEntries,
  PromptAnswer,
  QueueAnswer,
  type RpcCommand,
  type RpcEvent,
  type RpcUiResponse,
  StateAnswer,
  type TranscriptEvent,
} from "./rpc-protocol.ts";
import { Transcript } from "./transcript.ts";

const NOTICES_KEPT = 20;
const STREAM_MS = 100;
const NO_QUEUE: CodingQueue = { steering: [], followUp: [] };

export type CodingLink = {
  readonly folder: string;
  readonly sessionFile: string | null;
  readonly hasHistory: boolean;
  readonly running: boolean;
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
  #model: string | null = null;
  #compacting = false;
  #background = 0;
  #queue = NO_QUEUE;
  #dialogs: readonly CodingDialog[] = [];
  #notices: readonly CodingNotice[] = [];
  #nextNotice = 1;
  #sending = 0;
  #settled = 0;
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
      model: this.#model,
      compacting: this.#compacting,
      status: this.#status,
      interrupted: this.#link.running && this.#status.kind !== "running",
      background: this.#background,
      queue: this.#queue,
      dialogs: [...this.#dialogs],
      notices: [...this.#notices],
    };
  }

  get rows(): readonly TranscriptRow[] {
    return this.#transcript.rows;
  }

  async readHistory(): Promise<void> {
    const { sessionFile, hasHistory } = this.#link;
    if (sessionFile === null || !hasHistory || this.#transcript.rows.length > 0) return;
    const text = await readFile(sessionFile, "utf8").catch(() => "");
    if (this.#process !== undefined || this.#transcript.rows.length > 0) return;
    const entries = parseEntries(text);
    this.#transcript.load(entries, entries.at(-1)?.id ?? null);
    this.#options.transcribed();
  }

  start(): Promise<void> {
    return this.#inTurn(() => this.#start());
  }

  stop(): Promise<void> {
    return this.#inTurn(() => this.#stop());
  }

  restart(): Promise<void> {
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
      const settledBefore = this.#settled;
      const { disposition } = await this.#running().request(promptOf(text, timing), PromptAnswer);
      if (disposition === "started" && this.#settled === settledBefore) this.#runs();
    } finally {
      this.#sending -= 1;
      this.#armIdle();
    }
  }

  async interrupt(): Promise<CodingQueue> {
    const process = this.#running();
    const { steering, followUp } = await process.request({ type: "clear_queue" }, QueueAnswer);
    await process.send({ type: "abort" });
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
      if (this.#problem === undefined) this.#set({ kind: "failed", why });
      await this.#closeProcess();
      throw new Error(this.#problem ?? why, { cause });
    }
  }

  async #open(): Promise<void> {
    const { sessionFile, hasHistory } = this.#link;
    if (sessionFile !== null && hasHistory && (await isMissing(sessionFile)))
      throw new Error(`the choco-pi session file is gone: ${sessionFile}`);
    const process = new RpcProcess(await this.#options.launch(this.#link), {
      event: (event) => {
        this.#event(event);
      },
      exited: (exit) => {
        this.#exited(exit);
      },
    });
    this.#process = process;
    const state = await process.request({ type: "get_state" }, StateAnswer);
    if (this.#refusal !== undefined) throw new Error(this.#refusal);
    if (state.sessionFile === undefined) throw new Error("choco-pi did not name its session file");
    const { models } = await process.request({ type: "get_available_models" }, ModelsAnswer);
    const usable = models.find(
      ({ provider, id }) => provider === state.model?.provider && id === state.model.id,
    );
    this.#model = usable === undefined ? null : (usable.name ?? usable.id);
    const { entries, leafId } = await process.request({ type: "get_entries" }, EntriesAnswer);
    this.#transcript.load(knownEntries(entries), leafId);
    this.#options.transcribed();
    await this.#save({ sessionFile: state.sessionFile });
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
    const stopping = this.#status.kind === "stopping";
    this.#process = undefined;
    this.#background = 0;
    this.#compacting = false;
    this.#transcript.settle();
    this.#transcribed();
    this.#queue = NO_QUEUE;
    for (const { id } of this.#dialogs) this.#forget(id);
    if (this.#refusal !== undefined) this.#set({ kind: "refused", why: this.#refusal });
    else if (stopping) this.#set({ kind: "stopped" });
    else if (this.#problem === undefined) this.#set({ kind: "failed", why: exitReason(exit) });
    else this.#tell();
  }

  #event(event: RpcEvent): void {
    if (isTranscriptEvent(event)) this.#transcribe(event);
    else this.#sessionEvent(event);
  }

  #transcribe(event: TranscriptEvent): void {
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

  #sessionEvent(event: SessionEvent): void {
    if (event.type === "agent_start") {
      this.#runs();
    } else if (event.type === "agent_settled") {
      this.#settled += 1;
      this.#transcript.settle();
      this.#transcribed();
      if (this.#status.kind !== "stopping") this.#keep({ running: false });
      this.#progress({ kind: "ready" });
    } else if (event.type === "queue_update") {
      this.#queue = { steering: event.steering, followUp: event.followUp };
      this.#tell();
    } else if (event.method === "notify") {
      this.#notify(event.notifyType ?? "info", event.message);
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
    if (status.kind !== "background") return;
    this.#background = status.count;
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
      this.#background === 0 &&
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
