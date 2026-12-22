import { ChildProcess } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import { compile, map, num, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import { ResponseError } from "vscode-jsonrpc";
import {
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
  type MessageConnection,
} from "../clients/deps/vscode-jsonrpc.ts";
import { flushLatencyLog, getLatencyLogPath } from "../clients/latency-logger.ts";
import type { LSPProcess } from "../clients/lsp/launch.ts";
import { createLSPClient } from "../clients/lsp/client/create-client.ts";
import type { JsonObject } from "../clients/lsp/client/schemas.ts";
import type { LSPClientInfo } from "../clients/lsp/client/types.ts";

export interface RecordedMessage {
  method: string;
  params: RuntimeValue;
}

export type RequestResponder = (params: RuntimeValue) => RuntimeValue;

export interface LatencyRecord {
  phase: string;
  filePath?: string;
  durationMs?: number;
  metadata: Record<string, RuntimeValue>;
}

const isLatencyLine = compile(
  obj(
    {
      phase: opt(str()),
      filePath: opt(str()),
      durationMs: opt(num()),
      metadata: opt(map(unknown())),
    },
    { open: true },
  ),
).check;

export async function latencyRecords(phase: string): Promise<LatencyRecord[]> {
  await flushLatencyLog();
  const text = await readFile(getLatencyLogPath(), "utf8").catch(() => "");
  const records: LatencyRecord[] = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    const parsed: unknown = JSON.parse(line);
    if (!isLatencyLine(parsed) || parsed.phase !== phase) continue;
    records.push({
      phase,
      filePath: parsed.filePath,
      durationMs: parsed.durationMs,
      metadata: parsed.metadata ?? {},
    });
  }
  return records;
}

export class FakeChildProcess extends ChildProcess {
  readonly receivedSignals: Array<NodeJS.Signals | number | undefined> = [];
  exitOnSignal = true;

  override kill(signal?: NodeJS.Signals | number): boolean {
    this.receivedSignals.push(signal);
    if (this.exitOnSignal && signal !== undefined) {
      setImmediate(() => {
        this.simulateExit(null, signal);
      });
    }
    return true;
  }

  simulateExit(code: number | null, signal: NodeJS.Signals | number | null): void {
    Object.defineProperty(this, "exitCode", { value: code, configurable: true });
    Object.defineProperty(this, "signalCode", { value: signal, configurable: true });
    this.emit("exit", code, signal);
  }
}

export class FakeLspServer {
  readonly requests: RecordedMessage[] = [];
  readonly notifications: RecordedMessage[] = [];
  readonly connection: MessageConnection;
  private readonly responders: Map<string, RequestResponder>;

  constructor(connection: MessageConnection, responders: Record<string, RequestResponder>) {
    this.connection = connection;
    this.responders = new Map(Object.entries(responders));
    connection.onRequest((method, params) => this.answer(method, params));
    connection.onNotification((method, params) => {
      this.notifications.push({ method, params });
    });
    connection.listen();
  }

  respond(method: string, responder: RequestResponder): void {
    this.responders.set(method, responder);
  }

  requestsFor(method: string): RuntimeValue[] {
    return this.requests.filter((entry) => entry.method === method).map((entry) => entry.params);
  }

  notificationsFor(method: string): RuntimeValue[] {
    return this.notifications
      .filter((entry) => entry.method === method)
      .map((entry) => entry.params);
  }

  async waitForRequests(method: string, count = 1): Promise<RuntimeValue[]> {
    await waitUntil(
      () => this.requestsFor(method).length >= count,
      `${count} ${method} request(s)`,
    );
    return this.requestsFor(method);
  }

  async waitForNotifications(method: string, count = 1): Promise<RuntimeValue[]> {
    await waitUntil(
      () => this.notificationsFor(method).length >= count,
      `${count} ${method} notification(s)`,
    );
    return this.notificationsFor(method);
  }

  private answer(method: string, params: RuntimeValue): RuntimeValue {
    this.requests.push({ method, params });
    const responder = this.responders.get(method);
    if (!responder) return null;
    return responder(params);
  }
}

export function lspError(code: number, message: string): ResponseError {
  return new ResponseError(code, message);
}

export async function waitUntil(
  predicate: () => boolean,
  description: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${description}`);
    await delay(5);
  }
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface FakeLspPair {
  server: FakeLspServer;
  child: FakeChildProcess;
  stderr: PassThrough;
  lspProcess: LSPProcess;
  close(): void;
}

export function createFakeLspPair(responders: Record<string, RequestResponder>): FakeLspPair {
  const clientToServer = new PassThrough();
  const serverToClient = new PassThrough();
  const stderr = new PassThrough();
  const child = new FakeChildProcess();
  const connection = createMessageConnection(
    new StreamMessageReader(clientToServer),
    new StreamMessageWriter(serverToClient),
  );
  const server = new FakeLspServer(connection, responders);
  const lspProcess: LSPProcess = {
    process: child,
    stdin: clientToServer,
    stdout: serverToClient,
    stderr,
    pid: 0,
    command: "fake-lsp",
    args: [],
  };
  const close = (): void => {
    connection.dispose();
    clientToServer.end();
    serverToClient.end();
    stderr.end();
  };
  return { server, child, stderr, lspProcess, close };
}

export interface FakeSessionOptions {
  serverId?: string;
  capabilities?: JsonObject;
  initialization?: JsonObject;
  launchVariant?: "classic" | "native-ts7";
  responders?: Record<string, RequestResponder>;
}

export interface FakeSession extends FakeLspPair {
  client: LSPClientInfo;
  root: string;
  writeFile(name: string, content: string): Promise<string>;
  uriOf(filePath: string): string;
  dispose(): Promise<void>;
}

export async function createTempRoot(): Promise<string> {
  return realpath(await mkdtemp(path.join(tmpdir(), "lsp-client-behavior-")));
}

export async function startFakeSession(options: FakeSessionOptions = {}): Promise<FakeSession> {
  const root = await createTempRoot();
  const pair = createFakeLspPair({
    initialize: () => ({ capabilities: options.capabilities ?? {} }),
    ...options.responders,
  });
  const client = await createLSPClient({
    serverId: options.serverId ?? "fake",
    process: pair.lspProcess,
    root,
    initialization: options.initialization,
    launchVariant: options.launchVariant,
  });
  return {
    ...pair,
    client,
    root,
    async writeFile(name, content) {
      const filePath = path.join(root, name);
      await writeFile(filePath, content);
      return filePath;
    },
    uriOf: (filePath) => pathToFileURL(filePath).href,
    async dispose() {
      await client.shutdown({ fast: true });
      pair.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}
