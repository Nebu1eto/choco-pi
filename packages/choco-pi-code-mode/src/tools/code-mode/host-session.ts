import { errorMessage } from "@choco-pi/shared/value-guards";
import type { BoundaryRecord, BoundaryValue } from "../boundary.ts";
import { randomUUID } from "node:crypto";
import { CodeModeHostConnection } from "./host-connection.ts";
import type { HostMessage } from "./host-protocol.ts";

const DEFAULT_SHUTDOWN_GRACE_MS = 250;

type HostSessionOptions = {
  binary: string;
  shutdownGraceMs?: number | undefined;
  onMessage: (message: HostMessage) => void;
  onFailure: (error: Error) => void;
};

export class CodeModeHostSession {
  readonly id = randomUUID();
  private readonly connection: CodeModeHostConnection;
  private readonly shutdownGraceMs: number;
  private readonly onFailure: (error: Error) => void;
  private ready: Promise<void> | undefined;

  constructor(options: HostSessionOptions) {
    this.shutdownGraceMs = options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
    this.onFailure = options.onFailure;
    this.connection = new CodeModeHostConnection({
      binary: options.binary,
      onMessage: options.onMessage,
      onFailure: (error) => {
        this.ready = undefined;
        this.onFailure(error);
      },
    });
  }

  async start(): Promise<void> {
    if (this.ready) {
      await this.ready;
      return;
    }
    const ready = this.startSession();
    this.ready = ready;
    try {
      await ready;
    } catch (error) {
      this.connection.close(toError(error));
      throw error;
    }
  }

  private async startSession(): Promise<void> {
    await this.connection.start();
    await this.connection.request({
      method: "session/open",
      sessionId: this.id,
    });
  }

  nextRequestId(): number {
    return this.connection.nextRequestId();
  }

  expectInitial(id: number): Promise<BoundaryValue> {
    return this.connection.expectInitial(id);
  }

  requestWithId(
    id: number,
    request: BoundaryRecord,
    onValue?: (value: BoundaryValue) => void,
  ): Promise<BoundaryValue> {
    return this.connection.requestWithId(id, request, onValue);
  }

  send(message: BoundaryValue): void {
    this.connection.send(message);
  }

  rejectOperation(id: number, error: Error): void {
    this.connection.rejectOperation(id, error);
  }

  async shutdown(): Promise<void> {
    if (!this.connection.running) return;
    try {
      await Promise.race([
        this.connection.request({
          method: "session/shutdown",
          sessionId: this.id,
        }),
        shutdownDeadline(this.shutdownGraceMs),
      ]);
    } catch {}
    this.connection.close(new Error("Code-mode host shut down"));
  }
}

function shutdownDeadline(delayMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

function toError(error: BoundaryValue): Error {
  return error instanceof Error ? error : new Error(errorMessage(error));
}
