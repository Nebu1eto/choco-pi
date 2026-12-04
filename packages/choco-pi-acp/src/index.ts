import { ndJsonStream } from "@agentclientprotocol/sdk/unstable";
import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { PiAcpAgent } from "./acp/agent.ts";
import { createPiAcpAgentApp } from "./acp/agent-app.ts";
import { type BoundaryValue, errorMessage, isNumber } from "./boundary.ts";
import { resolvePiLaunch } from "./pi-rpc/command.ts";

export const ACP_MAX_INBOUND_FRAME_BYTES = 1_048_576;

type InboundFrameViolation = "frame_too_large" | "malformed_json";

async function runInteractivePi(cwd: string): Promise<never> {
  let launch;
  try {
    launch = await resolvePiLaunch(process.env.PI_ACP_PI_COMMAND);
  } catch (failure) {
    // SAFETY: command resolution may throw an arbitrary runtime value; errorMessage handles every value.
    const cause = failure as BoundaryValue;
    process.stderr.write(`choco-pi-acp: ${errorMessage(cause)}\n`);
    process.exit(1);
  }

  const { command, argsPrefix } = launch;
  const status = await new Promise<number | null>((settle) => {
    const child = spawn(command, argsPrefix, {
      cwd,
      stdio: ["inherit", "inherit", "inherit"],
      env: { ...process.env },
      shell: false,
    });
    let settled = false;
    child.once("error", () => {
      if (settled) return;
      settled = true;
      process.stderr.write("choco-pi-acp: could not start the interactive Pi setup.\n");
      settle(null);
    });
    child.once("exit", (code) => {
      if (settled) return;
      settled = true;
      settle(code);
    });
  });
  process.exit(isNumber(status) ? status : 1);
}

if (process.argv.includes("--terminal-login")) {
  await runInteractivePi(process.cwd());
}

const trustArgIndex = process.argv.indexOf("--terminal-trust");
if (trustArgIndex >= 0) {
  const requestedCwd = process.argv[trustArgIndex + 1];
  if (!requestedCwd || !isAbsolute(requestedCwd)) {
    process.stderr.write(
      "choco-pi-acp: --terminal-trust requires the absolute project path to review.\n",
    );
    process.exit(2);
  }
  const cwd = resolve(requestedCwd);
  try {
    if (!statSync(cwd).isDirectory()) throw new Error("not a directory");
  } catch {
    process.stderr.write(`choco-pi-acp: trust path is not a directory: ${cwd}\n`);
    process.exit(2);
  }
  process.stderr.write(
    `Review the project-local Pi files in ${cwd}. Pi will ask whether to trust them; this adapter does not pass --approve. Exit Pi after completing the one-time choice.\n`,
  );
  await runInteractivePi(cwd);
}

function writeStdout(chunk: Uint8Array): Promise<void> {
  return new Promise<void>((resolve) => {
    if (process.stdout.destroyed || !process.stdout.writable) {
      resolve();
      return;
    }

    try {
      process.stdout.write(chunk, () => {
        resolve();
      });
    } catch {
      resolve();
    }
  });
}

let currentAgent: PiAcpAgent | null = null;
let shutdownStarted = false;
let inboundFrameRejected = false;

async function shutdown(exitCode = 0): Promise<void> {
  if (shutdownStarted) return;
  shutdownStarted = true;
  const ownedAgent = currentAgent;
  currentAgent = null;
  try {
    await ownedAgent?.shutdown();
  } catch (failure) {
    // SAFETY: shutdown may reject with an arbitrary runtime value; errorMessage handles every value.
    const cause = failure as BoundaryValue;
    process.stderr.write(`choco-pi-acp: shutdown failed: ${errorMessage(cause)}\n`);
  }
  process.exit(exitCode);
}

async function rejectInboundFrame(
  reason: InboundFrameViolation,
  byteLength: number,
): Promise<void> {
  const response = {
    jsonrpc: "2.0",
    id: null,
    error: {
      code: -32700,
      message: "Parse error",
      data: { reason, byteLength, maxFrameBytes: ACP_MAX_INBOUND_FRAME_BYTES },
    },
  };
  process.stderr.write(
    `choco-pi-acp: closing ACP connection after ${reason} (bytes=${byteLength}, max=${ACP_MAX_INBOUND_FRAME_BYTES}).\n`,
  );
  await writeStdout(new TextEncoder().encode(`${JSON.stringify(response)}\n`));
  await shutdown(1);
}

class InboundFrameReader {
  private readonly controller: ReadableStreamDefaultController<Uint8Array>;
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  private frameParts: Uint8Array[] = [];
  private frameBytes = 0;
  private stopped = false;

  constructor(controller: ReadableStreamDefaultController<Uint8Array>) {
    this.controller = controller;
  }

  attach(): void {
    process.stdin.on("data", this.onData);
    process.stdin.on("end", this.onEnd);
    process.stdin.on("error", this.onError);
  }

  detach(): void {
    process.stdin.off("data", this.onData);
    process.stdin.off("end", this.onEnd);
    process.stdin.off("error", this.onError);
  }

  private readonly onData = (chunk: Buffer): void => {
    if (this.stopped) return;
    let start = 0;
    for (let index = 0; index < chunk.byteLength; index += 1) {
      if (chunk[index] !== 0x0a) continue;
      if (!this.append(chunk.subarray(start, index)) || !this.emitFrame(true)) return;
      start = index + 1;
    }
    this.append(chunk.subarray(start));
  };

  private readonly onEnd = (): void => {
    if (this.stopped) return;
    if (this.frameBytes > 0 && !this.emitFrame(false)) return;
    this.stopped = true;
    this.detach();
    this.controller.close();
  };

  private readonly onError = (error: Error): void => {
    if (this.stopped) return;
    this.stopped = true;
    this.detach();
    this.controller.error(error);
  };

  private fail(reason: InboundFrameViolation, byteLength: number): void {
    if (this.stopped) return;
    this.stopped = true;
    inboundFrameRejected = true;
    this.detach();
    process.stdin.pause();
    this.controller.error(new Error(`Invalid inbound ACP frame (${reason}, bytes=${byteLength})`));
    void rejectInboundFrame(reason, byteLength);
  }

  private append(part: Uint8Array): boolean {
    const nextBytes = this.frameBytes + part.byteLength;
    if (nextBytes > ACP_MAX_INBOUND_FRAME_BYTES) {
      this.fail("frame_too_large", nextBytes);
      return false;
    }
    if (part.byteLength > 0) this.frameParts.push(new Uint8Array(part));
    this.frameBytes = nextBytes;
    return true;
  }

  private joinedFrame(): Uint8Array {
    const frame = new Uint8Array(this.frameBytes);
    let offset = 0;
    for (const part of this.frameParts) {
      frame.set(part, offset);
      offset += part.byteLength;
    }
    return frame;
  }

  private isWellFormedJson(frame: Uint8Array): boolean {
    try {
      const text = this.decoder.decode(frame).trim();
      if (text) JSON.parse(text);
      return true;
    } catch {
      return false;
    }
  }

  private emitFrame(newline: boolean): boolean {
    const frame = this.joinedFrame();
    if (!this.isWellFormedJson(frame)) {
      this.fail("malformed_json", this.frameBytes);
      return false;
    }

    const forwarded = new Uint8Array(this.frameBytes + (newline ? 1 : 0));
    forwarded.set(frame);
    if (newline) forwarded[this.frameBytes] = 0x0a;
    this.controller.enqueue(forwarded);
    this.frameParts = [];
    this.frameBytes = 0;
    return true;
  }
}

function boundedAcpInput(): ReadableStream<Uint8Array> {
  let reader: InboundFrameReader | undefined;

  return new ReadableStream<Uint8Array>({
    start(controller) {
      reader = new InboundFrameReader(controller);
      reader.attach();
    },
    cancel() {
      reader?.detach();
    },
  });
}

const input = new WritableStream<Uint8Array>({ write: writeStdout });
const output = boundedAcpInput();

const stream = ndJsonStream(input, output);

createPiAcpAgentApp({
  onAgent: (instance) => {
    currentAgent = instance;
  },
}).connect(stream);

process.stdin.on("end", () => {
  if (!inboundFrameRejected) void shutdown();
});
process.stdin.on("close", () => {
  if (!inboundFrameRejected) void shutdown();
});

process.stdin.resume();
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

process.stdout.on("error", () => {
  void shutdown();
});
