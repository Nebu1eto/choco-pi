import { arr, bool, lit, obj, str, union } from "@earendil-works/pi-roam/v1";
import type {
  MachineProcess,
  MachineProcessOptions,
} from "@earendil-works/pi-roam/v1/worker/environments";
import { decode, validator } from "./validation.ts";

const IDLE_MS = 5 * 60_000;
const START_MS = 60_000;
const STDERR_KEPT = 4_000;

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
  #ended: Error | undefined;

  constructor(process: MachineProcess) {
    this.#process = process;
  }

  call(tool: string, input: ToolArguments, signal: AbortSignal | undefined): Promise<string> {
    if (this.#ended !== undefined) return Promise.reject(this.#ended);
    if (signal?.aborted === true) return Promise.reject(cancelled());
    const id = String(this.#nextId++);
    return new Promise<string>((resolve, reject) => {
      const cancel = (): void => {
        this.#write({ type: "cancel", id });
        this.settle(id, cancelled());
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
      signal?.addEventListener("abort", cancel, { once: true });
    });
  }

  settle(id: string, outcome: string | Error): void {
    const call = this.#calls.get(id);
    this.#calls.delete(id);
    if (outcome instanceof Error) call?.reject(outcome);
    else call?.resolve(outcome);
  }

  end(error: Error): void {
    this.#ended = error;
    for (const id of this.#calls.keys()) this.settle(id, error);
  }

  close(): void {
    this.#process.close();
  }

  #write(record: HostRequest): void {
    this.#process.write(`${JSON.stringify(record)}\n`);
  }
}

function cancelled(): Error {
  return new Error("the call was cancelled");
}

function unlessCancelled<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return work;
  const stopped = Promise.withResolvers<never>();
  const cancel = (): void => {
    stopped.reject(cancelled());
  };
  signal.addEventListener("abort", cancel, { once: true });
  return Promise.race([work, stopped.promise]).finally(() => {
    signal.removeEventListener("abort", cancel);
  });
}

export class ToolHostClient {
  readonly #start: StartHost;
  readonly #idleMs: number;
  #running: Promise<RunningHost> | undefined;
  #idle: NodeJS.Timeout | undefined;
  #active = 0;

  constructor(start: StartHost, idleMs = IDLE_MS) {
    this.#start = start;
    this.#idleMs = idleMs;
  }

  async call(tool: string, input: ToolArguments, signal?: AbortSignal): Promise<string> {
    if (signal?.aborted === true) throw cancelled();
    clearTimeout(this.#idle);
    this.#active += 1;
    try {
      this.#running ??= this.#open();
      const running = await unlessCancelled(this.#running, signal);
      return await running.call(tool, input, signal);
    } finally {
      this.#active -= 1;
      if (this.#active === 0 && this.#running !== undefined) this.#armIdle();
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
    const forget = (): void => {
      if (this.#running === opening) this.#running = undefined;
    };
    const opening = this.#opened(forget);
    opening.catch(forget);
    return opening;
  }

  async #opened(forget: () => void): Promise<RunningHost> {
    const ready = Promise.withResolvers<undefined>();
    let errors = "";
    let host: RunningHost | undefined;
    let rest = "";
    const stdout = new TextDecoder();
    const stderr = new TextDecoder();
    let stop: (() => void) | undefined;
    const broken = (): void => {
      const error = new Error("choco-pi speaks another protocol");
      forget();
      ready.reject(error);
      host?.end(error);
      stop?.();
    };
    const process = await this.#start({
      onStdout: (bytes) => {
        const lines = (rest + stdout.decode(bytes, { stream: true })).split("\n");
        rest = lines.pop() ?? "";
        for (const line of lines) {
          const answer = decode(answers, line);
          if (answer === undefined) broken();
          else if (answer.type === "ready") ready.resolve(undefined);
          else host?.settle(answer.id, answer.is_error ? new Error(answer.text) : answer.text);
        }
      },
      onStderr: (bytes) => {
        errors = (errors + stderr.decode(bytes, { stream: true })).slice(-STDERR_KEPT);
      },
    });
    stop = () => {
      process.close();
    };
    const running = new RunningHost(process);
    host = running;
    const ended = (): void => {
      const last = errors.trim().split("\n").at(-1) ?? "";
      const error = new Error(`choco-pi's tools stopped${last === "" ? "" : `: ${last}`}`);
      forget();
      ready.reject(error);
      running.end(error);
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
