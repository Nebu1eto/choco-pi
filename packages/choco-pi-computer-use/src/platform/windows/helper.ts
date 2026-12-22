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

export const WINDOWS_HELPER_PROTOCOL_VERSION = 4;
export function windowsHelperPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = os.homedir(),
): string {
  const override = env.PI_COMPUTER_USE_WINDOWS_HELPER_PATH;
  if (override) return override;
  return path.join(piAgentDir(env, home), "helpers", "pi-computer-use", "windows-bridge.exe");
}
const WINDOWS_HELPER_PATH = windowsHelperPath();

class WindowsHelperClient {
  private installChecked = false;
  private child?: ChildProcessWithoutNullStreams;
  private readonly channel = new HelperCommandChannel("Windows", WINDOWS_HELPER_PROTOCOL_VERSION);

  dispose(): void {
    this.channel.rejectAll(new Error("Windows helper closed because the Pi session ended."));
    const child = this.child;
    this.child = undefined;
    if (child) closeHelperProcess(child);
  }

  async ensureInstalled(signal?: AbortSignal): Promise<void> {
    if ((await isExecutable(WINDOWS_HELPER_PATH)) && this.installChecked) return;
    await runHelperSetup("windows", { signal });
    this.installChecked = true;
    if (!(await isExecutable(WINDOWS_HELPER_PATH)))
      throw new Error(`Failed to install Windows helper at ${WINDOWS_HELPER_PATH}.`);
  }

  private async process(signal?: AbortSignal): Promise<ChildProcessWithoutNullStreams> {
    await this.ensureInstalled(signal);
    if (this.child?.exitCode === null && !this.child.killed) return this.child;
    const child = this.channel.open(WINDOWS_HELPER_PATH);
    child.on("exit", () => {
      if (this.child === child) this.child = undefined;
    });
    child.on("error", () => {
      if (this.child === child) this.child = undefined;
    });
    this.child = child;
    return child;
  }

  async command(
    cmd: string,
    args: RuntimeValue,
    options?: HelperCommandOptions,
  ): Promise<JsonField> {
    const child = await this.process(options?.signal);
    return this.channel.send(child, cmd, args, { timeoutMs: options?.timeoutMs });
  }
}

export const windowsHelper = new WindowsHelperClient();
