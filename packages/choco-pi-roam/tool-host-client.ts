import { arr, bool, lit, obj, str, union } from "@earendil-works/pi-roam/v1";
import type {
  MachineProcess,
  MachineProcessOptions,
} from "@earendil-works/pi-roam/v1/worker/environments";
import { validator } from "./validation.ts";

const IDLE_MS = 5 * 60_000;
const START_MS = 60_000;

const Answer = union([
  obj({ type: lit("ready"), protocol: lit(1), tools: arr(str()) }),
  obj({ type: lit("result"), id: str(), text: str(), is_error: bool() }),
]);
const answers = validator(Answer);

export type ToolArguments = {
  readonly [name: string]: string | number | boolean | readonly string[] | undefined;
};
export type StartHost = (
  output: Pick<MachineProcessOptions, "onStdout" | "onStderr">,
) => Promise<MachineProcess>;

type HostRequest =
  | { readonly type: "cancel"; readonly id: string }
  | {
      readonly type: "call";
      readonly id: string;
      readonly tool: string;
      readonly arguments: ToolArguments;
    };
type Waiting = { resolve(text: string): void; reject(error: Error): void };

class RunningHost {
  readonly #process: MachineProcess;
  readonly #calls = new Map<string, Waiting>();
  #nextId = 1;

  constructor(process: MachineProcess) {
    this.#process = process;
  }

  get idle(): boolean {
    return this.#calls.size === 0;
  }

  call(tool: string, input: ToolArguments, signal: AbortSignal | undefined): Promise<string> {
    const id = String(this.#nextId++);
    return new Promise<string>((resolve, reject) => {
      const cancel = (): void => {
        this.#write({ type: "cancel", id });
        this.settle(id, new Error("the call was cancelled"));
      };
      const done = (): void => {
        signal?.removeEventListener("abort", cancel);
      };
      this.#calls.set(id, {
        resolve: (text) => {
          done();
          resolve(text);
        },
        reject: (error) => {
          done();
          reject(error);
        },
      });
      this.#write({ type: "call", id, tool, arguments: input });
      if (signal?.aborted === true) cancel();
      else signal?.addEventListener("abort", cancel, { once: true });
    });
  }

  settle(id: string, outcome: string | Error): void {
    const call = this.#calls.get(id);
    this.#calls.delete(id);
    if (outcome instanceof Error) call?.reject(outcome);
    else call?.resolve(outcome);
  }

  fail(error: Error): void {
    for (const id of this.#calls.keys()) this.settle(id, error);
  }

  close(): void {
    this.#process.close();
  }

  #write(record: HostRequest): void {
    this.#process.write(`${JSON.stringify(record)}\n`);
  }
}

export class ToolHostClient {
  readonly #start: StartHost;
  readonly #idleMs: number;
  #running: Promise<RunningHost> | undefined;
  #idle: NodeJS.Timeout | undefined;

  constructor(start: StartHost, idleMs = IDLE_MS) {
    this.#start = start;
    this.#idleMs = idleMs;
  }

  async call(tool: string, input: ToolArguments, signal?: AbortSignal): Promise<string> {
    clearTimeout(this.#idle);
    this.#running ??= this.#open();
    const running = await this.#running;
    try {
      return await running.call(tool, input, signal);
    } finally {
      if (running.idle) this.#armIdle();
    }
  }

  close(): void {
    clearTimeout(this.#idle);
    const running = this.#running;
    this.#running = undefined;
    running?.then(
      (host) => {
        host.close();
      },
      () => undefined,
    );
  }

  #armIdle(): void {
    clearTimeout(this.#idle);
    this.#idle = setTimeout(() => {
      this.close();
    }, this.#idleMs);
    this.#idle.unref();
  }

  #open(): Promise<RunningHost> {
    const opening = this.#opened();
    opening.catch(() => {
      if (this.#running === opening) this.#running = undefined;
    });
    return opening;
  }

  async #opened(): Promise<RunningHost> {
    const ready = Promise.withResolvers<undefined>();
    const errors: string[] = [];
    let host: RunningHost | undefined;
    let rest = "";
    const decoder = new TextDecoder();
    const process = await this.#start({
      onStdout: (bytes) => {
        const lines = (rest + decoder.decode(bytes, { stream: true })).split("\n");
        rest = lines.pop() ?? "";
        for (const line of lines) {
          const answer: unknown = JSON.parse(line);
          if (!answers.check(answer)) ready.reject(new Error("choco-pi speaks another protocol"));
          else if (answer.type === "ready") ready.resolve(undefined);
          else host?.settle(answer.id, answer.is_error ? new Error(answer.text) : answer.text);
        }
      },
      onStderr: (bytes) => {
        errors.push(decoder.decode(bytes));
      },
    });
    const running = new RunningHost(process);
    host = running;
    const ended = (): void => {
      const last = errors.join("").trim().split("\n").at(-1) ?? "";
      const error = new Error(`choco-pi's tools stopped${last === "" ? "" : `: ${last}`}`);
      this.#running = undefined;
      ready.reject(error);
      running.fail(error);
    };
    process.exited.then(ended, ended);
    const slow = setTimeout(() => {
      ready.reject(new Error("choco-pi's tools did not start in time"));
      process.close();
    }, START_MS);
    try {
      await ready.promise;
      return running;
    } finally {
      clearTimeout(slow);
    }
  }
}
