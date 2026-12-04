import type { BoundaryValue } from "../boundary.ts";
import { isStringValue } from "../boundary.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { CustomToolDefinition } from "./types.ts";

const MAX_OUTPUT_BYTES = 50 * 1024;

interface CustomToolSettlers {
  resolve(output: string): void;
  reject(error: Error): void;
}

class CustomToolOutput {
  stdout = "";
  stderr = "";
  private bytes = 0;
  private readonly stdoutDecoder = new StringDecoder("utf8");
  private readonly stderrDecoder = new StringDecoder("utf8");

  accept(target: "stdout" | "stderr", chunk: Buffer | string): boolean {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.bytes += buffer.length;
    if (this.bytes > MAX_OUTPUT_BYTES) return false;
    if (target === "stdout") this.stdout += this.stdoutDecoder.write(buffer);
    else this.stderr += this.stderrDecoder.write(buffer);
    return true;
  }

  flush(): void {
    this.stdout += this.stdoutDecoder.end();
    this.stderr += this.stderrDecoder.end();
  }
}

export async function runCustomTool(
  tool: CustomToolDefinition,
  input: BoundaryValue,
  cwd: string,
  signal?: AbortSignal,
): Promise<string> {
  if (tool.disabledReason) throw new Error(`${tool.name} is disabled: ${tool.disabledReason}`);
  if (!isStringValue(input)) throw new Error(`${tool.name} expects a string input`);
  if (signal?.aborted) throw new Error(`${tool.name} aborted`);
  const args = tool.input === "arg" ? [...tool.args, input] : [...tool.args];
  return new Promise<string>((resolve, reject) => {
    superviseCustomTool(tool, input, args, cwd, signal, { resolve, reject });
  });
}

function killProcessTree(child: ChildProcess): void {
  try {
    if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
    else child.kill("SIGKILL");
  } catch {
    child.kill();
  }
}

function superviseCustomTool(
  tool: CustomToolDefinition,
  input: string,
  args: string[],
  cwd: string,
  signal: AbortSignal | undefined,
  settle: CustomToolSettlers,
): void {
  const child = spawn(tool.command, args, {
    cwd,
    shell: false,
    detached: process.platform !== "win32",
    stdio: [tool.input === "stdin" ? "pipe" : "ignore", "pipe", "pipe"],
  });
  const output = new CustomToolOutput();
  let settled = false;
  const finish = (callback: () => void) => {
    if (settled) return;
    settled = true;
    signal?.removeEventListener("abort", onAbort);
    callback();
  };
  const append = (target: "stdout" | "stderr", chunk: Buffer | string) => {
    if (output.accept(target, chunk)) return;
    killProcessTree(child);
    finish(() => {
      settle.reject(new Error(`${tool.name} output exceeded ${MAX_OUTPUT_BYTES} bytes`));
    });
  };
  const onAbort = () => {
    killProcessTree(child);
    finish(() => {
      settle.reject(new Error(`${tool.name} aborted`));
    });
  };
  child.stdout?.on("data", (chunk: Buffer | string) => {
    append("stdout", chunk);
  });
  child.stderr?.on("data", (chunk: Buffer | string) => {
    append("stderr", chunk);
  });
  child.on("error", (error) => {
    finish(() => {
      settle.reject(error);
    });
  });
  child.on("close", (code) => {
    finish(() => {
      settleCustomToolClose(tool.name, output, code, settle);
    });
  });
  signal?.addEventListener("abort", onAbort, { once: true });
  if (tool.input !== "stdin") return;
  child.stdin?.on("error", (error) => {
    killProcessTree(child);
    finish(() => {
      settle.reject(error);
    });
  });
  child.stdin?.end(input);
}

function settleCustomToolClose(
  toolName: string,
  output: CustomToolOutput,
  code: number | null,
  settle: CustomToolSettlers,
): void {
  output.flush();
  if (code === 0) {
    settle.resolve(output.stdout.trimEnd() || output.stderr.trimEnd() || "(no output)");
    return;
  }
  const stderr = output.stderr.trim();
  settle.reject(
    new Error(`${toolName} exited with code ${code ?? "unknown"}${stderr ? `: ${stderr}` : ""}`),
  );
}
