import type { ChildProcessWithoutNullStreams } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { piAgentDir } from "@choco-pi/shared/pi-paths";
import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import type { JsonField } from "../../json.ts";
import {
  closeHelperProcess,
  HelperCommandChannel,
  runHelperSetup,
  type HelperCommandOptions,
} from "../helper-process.ts";
import { isExecutable } from "../run-process.ts";

export const LINUX_HELPER_PROTOCOL_VERSION = 4;
export function linuxHelperPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = os.homedir(),
): string {
  const override = env.PI_COMPUTER_USE_LINUX_HELPER_PATH;
  if (override) return override;
  return path.join(piAgentDir(env, home), "helpers", "pi-computer-use", "linux-bridge");
}
const LINUX_HELPER_PATH = linuxHelperPath();

async function waitForShared<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) throw new Error("Operation aborted.");
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new Error("Operation aborted."));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    const detach = () => {
      signal.removeEventListener("abort", onAbort);
    };
    promise.then((value) => {
      detach();
      resolve(value);
    }, detach);
    promise.catch(reject);
  });
}

class LinuxHelperClient {
  private installChecked = false;
  private installPromise?: Promise<void>;
  private child?: ChildProcessWithoutNullStreams;
  private processPromise?: Promise<ChildProcessWithoutNullStreams>;
  private readonly channel = new HelperCommandChannel("Linux", LINUX_HELPER_PROTOCOL_VERSION);

  dispose(): void {
    this.channel.rejectAll(new Error("Linux helper closed because the Pi session ended."));
    const child = this.child;
    this.child = undefined;
    if (child) closeHelperProcess(child);
  }

  async ensureInstalled(signal?: AbortSignal): Promise<void> {
    if ((await isExecutable(LINUX_HELPER_PATH)) && this.installChecked) return;
    if (!this.installPromise) {
      const installPromise = (async () => {
        await runHelperSetup("linux", {
          env: { PI_COMPUTER_USE_LINUX_HELPER_PATH: LINUX_HELPER_PATH },
        });
        if (!(await isExecutable(LINUX_HELPER_PATH)))
          throw new Error(`Failed to install Linux helper at ${LINUX_HELPER_PATH}.`);
        this.installChecked = true;
      })();
      this.installPromise = installPromise;
      installPromise.then(
        () => {
          if (this.installPromise === installPromise) this.installPromise = undefined;
        },
        () => {
          if (this.installPromise === installPromise) this.installPromise = undefined;
        },
      );
    }
    await waitForShared(this.installPromise, signal);
  }

  private async process(signal?: AbortSignal): Promise<ChildProcessWithoutNullStreams> {
    await this.ensureInstalled(signal);
    if (this.processPromise) return waitForShared(this.processPromise, signal);
    if (this.child?.exitCode === null && !this.child.killed) return this.child;
    if (!this.processPromise) {
      const processPromise = this.startProcess();
      this.processPromise = processPromise;
      processPromise.then(
        () => {
          if (this.processPromise === processPromise) this.processPromise = undefined;
        },
        () => {
          if (this.processPromise === processPromise) this.processPromise = undefined;
        },
      );
    }
    return waitForShared(this.processPromise, signal);
  }

  private async startProcess(): Promise<ChildProcessWithoutNullStreams> {
    const child = this.channel.open(LINUX_HELPER_PATH);
    child.on("exit", (code, signalName) => {
      if (this.child !== child) return;
      this.child = undefined;
      this.channel.rejectAll(
        new Error(
          `Linux helper exited${signalName ? ` on ${signalName}` : ` with code ${code ?? "unknown"}`}.`,
        ),
      );
    });
    child.on("error", (error) => {
      if (this.child !== child) return;
      this.child = undefined;
      this.channel.rejectAll(error);
    });
    this.child = child;
    return new Promise<ChildProcessWithoutNullStreams>((resolve, reject) => {
      child.once("spawn", () => {
        resolve(child);
      });
      child.once("error", reject);
    });
  }

  async command(
    cmd: string,
    args: RuntimeValue,
    options?: HelperCommandOptions,
  ): Promise<JsonField> {
    const child = await this.process(options?.signal);
    return this.channel.send(child, cmd, args, options);
  }
}

export const linuxHelper = new LinuxHelperClient();
