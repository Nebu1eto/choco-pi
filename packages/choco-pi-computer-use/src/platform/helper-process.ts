import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import { isJsonObject, isNumber, isString, type JsonField } from "../json.ts";
import { runProcess } from "./run-process.ts";

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const HELPER_SETUP_TIMEOUT_MS = 60_000;
const COMMAND_TIMEOUT_MS = 15_000;

const SETUP_HELPER_SCRIPT = path.join(PACKAGE_ROOT, "scripts", "setup-helper.ts");

export interface HelperCommandOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

interface HelperResponseEnvelope {
  id: string;
  protocolVersion?: number;
  ok?: JsonField;
  result: JsonField;
  error?: { message?: string; code?: string };
}

function decodeEnvelopeLine(line: string): HelperResponseEnvelope | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isJsonObject(parsed) || !isString(parsed.id)) return undefined;
  const { id, protocolVersion, ok, result, error } = parsed;
  return {
    id,
    protocolVersion: isNumber(protocolVersion) ? protocolVersion : undefined,
    ok,
    result,
    error: isJsonObject(error)
      ? {
          message: isString(error.message) ? error.message : undefined,
          code: isString(error.code) ? error.code : undefined,
        }
      : undefined,
  };
}

interface PendingCommand {
  resolve(value: JsonField): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

export function protocolMismatchError(
  platform: string,
  expected: number,
  actual: number | undefined,
): Error {
  return new Error(
    `${platform} helper protocol mismatch: expected ${expected}, got ${actual ?? "unknown"}. Restart Pi to use the installed helper.`,
  );
}

export async function runHelperSetup(
  platform: "linux" | "windows",
  options: { signal?: AbortSignal; env?: NodeJS.ProcessEnv } = {},
): Promise<void> {
  await runProcess(
    process.execPath,
    [SETUP_HELPER_SCRIPT, "--platform", platform, "--runtime"],
    HELPER_SETUP_TIMEOUT_MS,
    options.signal,
    { ...process.env, ELECTRON_RUN_AS_NODE: "1", BUN_BE_BUN: "1", ...options.env },
  );
}

export function closeHelperProcess(child: ChildProcessWithoutNullStreams): void {
  child.stdin.destroy();
  child.stdout.destroy();
  child.stderr.destroy();
  child.kill("SIGTERM");
  child.unref();
}

export class HelperCommandChannel {
  private buffer = "";
  private readonly pending = new Map<string, PendingCommand>();
  private readonly platform: string;
  private readonly protocolVersion: number;

  constructor(platform: string, protocolVersion: number) {
    this.platform = platform;
    this.protocolVersion = protocolVersion;
  }

  open(helperPath: string): ChildProcessWithoutNullStreams {
    const child = spawn(helperPath, [], { stdio: ["pipe", "pipe", "pipe"] });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdin.setDefaultEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      this.receive(chunk);
    });
    this.buffer = "";
    return child;
  }

  rejectAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    this.buffer = "";
  }

  private receive(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const newline = this.buffer.indexOf("\n");
      if (newline < 0) return;
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      const parsed = decodeEnvelopeLine(line);
      if (!parsed) continue;
      const pending = this.pending.get(parsed.id);
      if (!pending) continue;
      this.pending.delete(parsed.id);
      clearTimeout(pending.timer);
      if (parsed.protocolVersion !== this.protocolVersion) {
        pending.reject(
          protocolMismatchError(this.platform, this.protocolVersion, parsed.protocolVersion),
        );
      } else if (parsed.ok === true) {
        pending.resolve(parsed.result);
      } else {
        const error: Error & { code?: string } = new Error(
          parsed.error?.message ?? `${this.platform} helper command failed.`,
        );
        error.code = parsed.error?.code;
        pending.reject(error);
      }
    }
  }

  send(
    child: ChildProcessWithoutNullStreams,
    cmd: string,
    args: RuntimeValue,
    options?: HelperCommandOptions,
  ): Promise<JsonField> {
    const id = randomUUID();
    const timeoutMs = options?.timeoutMs ?? COMMAND_TIMEOUT_MS;
    return new Promise<JsonField>((resolve, reject) => {
      const onAbort = () => {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new Error("Operation aborted."));
      };
      const timer = setTimeout(() => {
        options?.signal?.removeEventListener("abort", onAbort);
        this.pending.delete(id);
        reject(new Error(`Helper command '${cmd}' timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          options?.signal?.removeEventListener("abort", onAbort);
          resolve(value);
        },
        reject: (error) => {
          options?.signal?.removeEventListener("abort", onAbort);
          reject(error);
        },
        timer,
      });
      options?.signal?.addEventListener("abort", onAbort, { once: true });
      child.stdin.write(
        `${JSON.stringify({ protocolVersion: this.protocolVersion, id, cmd, args })}\n`,
        (error) => {
          if (!error) return;
          options?.signal?.removeEventListener("abort", onAbort);
          this.pending.delete(id);
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  }
}
