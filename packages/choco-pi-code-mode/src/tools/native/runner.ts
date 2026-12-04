import { isStringValue } from "../boundary.ts";
import type { BoundaryValue } from "../boundary.ts";
import { spawn } from "node:child_process";
import { formatNativeBinaryError, nativeBinaryRecoveryMessage } from "../../native-binary-error.ts";

export interface RunBundledToolOptions {
  binary: string;
  args: string[];
  stdin?: string | undefined;
  cwd: string;
  env?: NodeJS.ProcessEnv | undefined;
  maxBuffer?: number | undefined;
  signal?: AbortSignal | undefined;
  label?: string | undefined;
}

export interface BundledToolResult {
  stdout: string;
  stderr: string;
  status: number | null;
}

const DEFAULT_MAX_BUFFER = 64 * 1024 * 1024;

interface BundledToolSettlers {
  resolve(result: BundledToolResult): void;
  reject(error: Error): void;
}

interface StdinFailure {
  error: Error | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
}

class BundledToolOutput {
  stdout = "";
  stderr = "";
  readonly limit: number;
  private bytes = 0;

  constructor(limit: number) {
    this.limit = limit;
  }

  accept(target: "stdout" | "stderr", chunk: Buffer | string): boolean {
    const text = isStringValue(chunk) ? chunk : chunk.toString("utf8");
    this.bytes += Buffer.byteLength(text, "utf8");
    if (this.bytes > this.limit) return false;
    if (target === "stdout") this.stdout += text;
    else this.stderr += text;
    return true;
  }
}

export function runBundledTool(options: RunBundledToolOptions): Promise<BundledToolResult> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error("Operation aborted"));
      return;
    }
    superviseBundledTool(options, { resolve, reject });
  });
}

function superviseBundledTool(options: RunBundledToolOptions, settle: BundledToolSettlers): void {
  const { binary, stdin, signal } = options;
  const toolLabel = options.label ?? "tool";
  const output = new BundledToolOutput(options.maxBuffer ?? DEFAULT_MAX_BUFFER);
  const stdinFailure: StdinFailure = { error: undefined, timer: undefined };
  let settled = false;
  const child = spawn(binary, options.args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });

  const onAbort = () => {
    child.kill();
    finish(() => {
      settle.reject(new Error("Operation aborted"));
    });
  };
  const finish = (fn: () => void) => {
    if (settled) return;
    settled = true;
    if (stdinFailure.timer) clearTimeout(stdinFailure.timer);
    signal?.removeEventListener("abort", onAbort);
    fn();
  };
  const append = (target: "stdout" | "stderr", chunk: Buffer | string) => {
    if (output.accept(target, chunk)) return;
    child.kill();
    finish(() => {
      settle.reject(new Error(`${toolLabel} output exceeded ${output.limit} bytes`));
    });
  };

  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: Buffer | string) => {
    append("stdout", chunk);
  });
  child.stderr?.on("data", (chunk: Buffer | string) => {
    append("stderr", chunk);
  });
  child.on("error", (error) => {
    finish(() => {
      settle.reject(new Error(formatNativeBinaryError(toolLabel, error, { binaryPath: binary })));
    });
  });
  child.on("close", (status) => {
    finish(() => {
      settleClosedTool(settle, toolLabel, output, stdinFailure.error, status);
    });
  });
  signal?.addEventListener("abort", onAbort, { once: true });
  if (stdin === undefined) return;
  child.stdin?.on("error", (error) => {
    if (settled) return;
    stdinFailure.error = error;
    child.kill();
    stdinFailure.timer = setTimeout(() => {
      finish(() => {
        settle.reject(error);
      });
    }, 50);
  });
  child.stdin?.end(stdin);
}

function settleClosedTool(
  settle: BundledToolSettlers,
  toolLabel: string,
  output: BundledToolOutput,
  stdinError: Error | undefined,
  status: number | null,
): void {
  const nativeFailure =
    status === 0
      ? undefined
      : nativeBinaryRecoveryMessage(toolLabel, output.stderr || output.stdout);
  if (nativeFailure) settle.reject(new Error(nativeFailure));
  else if (stdinError) settle.reject(stdinError);
  else settle.resolve({ stdout: output.stdout, stderr: output.stderr, status });
}

export function parseSingleJsonLine(stdout: string, label: string): BoundaryValue {
  const jsonLine = stdout
    .trimEnd()
    .split("\n")
    .findLast((line) => line.trimStart().startsWith("{"));
  if (!jsonLine) throw new Error(`${label} did not return structured JSON output`);
  const parsed: unknown = JSON.parse(jsonLine);
  return parsed;
}
