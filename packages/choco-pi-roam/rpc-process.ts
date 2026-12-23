import { type ChildProcess, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import {
  parseInbound,
  type RpcAnswer,
  type RpcCommand,
  type RpcEvent,
  type RpcResponse,
  type RpcUiResponse,
} from "./rpc-protocol.ts";

const STDERR_KEPT = 8_192;
const DRAIN_MS = 500;
const GRACE_MS = 15_000;
const TERMINATE_MS = 5_000;

export type RpcExit = {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderr: string;
};

export type RpcLaunch = {
  readonly command: string;
  readonly args: readonly string[];
  readonly folder: string;
  readonly env: NodeJS.ProcessEnv;
};

export type RpcListener = {
  event(event: RpcEvent): void;
  exited(exit: RpcExit): void;
};

type Waiting = { answered(response: RpcResponse): void; ended(): void };

export class RpcProcess {
  readonly #child: ChildProcess;
  readonly #listener: RpcListener;
  readonly #waiting = new Map<string, Waiting>();
  readonly #exit: Promise<void>;
  #nextId = 1;
  #rest = "";
  #stderr = "";
  #ended = false;
  #closing: Promise<void> | undefined;

  constructor(launch: RpcLaunch, listener: RpcListener) {
    this.#listener = listener;
    const child = spawn(launch.command, launch.args, {
      cwd: launch.folder,
      env: launch.env,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.#child = child;
    const decoder = new StringDecoder("utf8");
    child.stdout.on("data", (chunk: Buffer) => {
      this.#read(decoder.write(chunk));
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (text: string) => {
      this.#stderr = (this.#stderr + text).slice(-STDERR_KEPT);
    });
    child.stdin.on("error", () => undefined);
    this.#exit = this.#watch(child);
  }

  async request<T>(command: RpcCommand, answer: RpcAnswer<T>): Promise<T> {
    const response = await this.send(command);
    if (answer.check(response)) return response.data;
    throw new Error(`choco-pi answered ${command.type} in an unknown form`);
  }

  send(command: RpcCommand): Promise<RpcResponse> {
    if (this.#ended || this.#closing !== undefined)
      return Promise.reject(new Error("choco-pi is not running"));
    const id = `roam-${this.#nextId++}`;
    return new Promise((resolve, reject) => {
      this.#waiting.set(id, {
        answered: (response) => {
          if (response.success) resolve(response);
          else reject(new Error(response.error ?? `choco-pi refused ${command.type}`));
        },
        ended: () => {
          reject(new Error(`choco-pi ended before it confirmed ${command.type}`));
        },
      });
      this.#write(Object.assign({ id }, command));
    });
  }

  respond(response: RpcUiResponse): void {
    if (!this.#ended) this.#write(response);
  }

  close(graceMs = GRACE_MS): Promise<void> {
    this.#closing ??= this.#close(graceMs);
    return this.#closing;
  }

  async #close(graceMs: number): Promise<void> {
    this.#child.stdin?.end();
    if (await this.#exitsWithin(graceMs)) return;
    this.#child.kill("SIGTERM");
    if (await this.#exitsWithin(TERMINATE_MS)) return;
    this.#child.kill("SIGKILL");
    await this.#exit;
  }

  async #exitsWithin(ms: number): Promise<boolean> {
    const timer = new AbortController();
    const late = delay(ms, false, { signal: timer.signal }).catch(() => false);
    const exited = await Promise.race([this.#exit.then(() => true), late]);
    timer.abort();
    return exited;
  }

  #watch(child: ChildProcess): Promise<void> {
    return new Promise((resolve) => {
      const drained = new Promise<void>((closed) => {
        child.once("close", () => {
          closed();
        });
      });
      const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
        this.#ended = true;
        const waiting = [...this.#waiting.values()];
        this.#waiting.clear();
        this.#listener.exited({ code, signal, stderr: this.#stderr.trim() });
        for (const one of waiting) one.ended();
        resolve();
      };
      child.once("error", (error) => {
        this.#stderr += error.message;
        if (child.pid === undefined) finish(null, null);
      });
      child.once("exit", (code, signal) => {
        void Promise.race([drained, delay(DRAIN_MS)]).then(() => {
          finish(code, signal);
        });
      });
    });
  }

  #write(record: RpcCommand | RpcUiResponse): void {
    this.#child.stdin?.write(`${JSON.stringify(record)}\n`);
  }

  #read(text: string): void {
    const lines = (this.#rest + text).split("\n");
    this.#rest = lines.pop() ?? "";
    for (const line of lines) {
      const record = parseInbound(line);
      if (record === undefined) continue;
      if (record.type === "response") this.#answer(record);
      else this.#listener.event(record);
    }
  }

  #answer(response: RpcResponse): void {
    const waiting = this.#waiting.get(response.id);
    this.#waiting.delete(response.id);
    waiting?.answered(response);
  }
}
