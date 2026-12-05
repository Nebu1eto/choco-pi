import {
  arr,
  bool,
  compile,
  lit,
  num,
  obj,
  oneOf,
  opt,
  str,
  union,
  unknown,
} from "@earendil-works/pi-schema";
import type { RuntimeGuard, RuntimeValue } from "../../tools/runtime-values.ts";
import { isRuntimeNumber, isRuntimeString } from "../../tools/runtime-values.ts";
import { isObjectRecord, type LspBoundaryValue } from "../runtime-guards.ts";
import { LspDiagnosticSchema, LspWireDiagnosticSchema } from "../lsp/client/schemas.ts";
import { isMcpAnalyzeResult } from "./analyze-result-schema.ts";

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { writeFileAtomicAsync } from "../atomic-write.ts";
import type { LSPCodeAction, LSPDiagnostic } from "../lsp/client.ts";
import type { McpAnalyzeResult } from "./analyze.ts";
import { diagnosticsIpcPathForCwd, isOwnSocket, workspaceHash } from "./warm-socket-path.ts";

export const WARM_DIAGNOSTICS_SCHEMA_VERSION = 1;
export const WARM_CODE_ACTION_LOOKUP_LIMIT = 6;

export function ipcPathForCwd(cwd: string): string {
  const hash = workspaceHash(cwd);
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\choco-pi-lsp-mcp-${hash}`;
  }
  return path.join(os.tmpdir(), `choco-pi-lsp-mcp-${hash}.sock`);
}

export interface WarmDiagnosticsRequest {
  route: "diagnostics";
  version: number;
  file: string;
  cwd: string;
  content: string;
  contentHash: string;
  deadlineAt: number;
}

export interface WarmDiagnosticsResponse {
  route: "diagnostics";
  version: number;
  diagnostics: LSPDiagnostic[];
  contentHash: string;
  servedAt: number;
  fresh: boolean;
  inconclusive: boolean;
  confirmation?: "confirmed" | "partial";
  unconfirmedServerIds?: string[];
}

export interface WarmCodeActionRange {
  start: { line: number; character: number };
  end: { line: number; character: number };
}

export interface WarmCodeActionsRequest {
  route: "code-actions";
  version: number;
  file: string;
  cwd: string;
  contentHash: string;
  ranges: WarmCodeActionRange[];
  deadlineAt: number;
}

export interface WarmCodeActionsResponse {
  route: "code-actions";
  version: number;
  contentHash: string;
  servedAt: number;
  actions: LSPCodeAction[][];
}

export type WarmCodeActionsResult =
  | { available: true; response: WarmCodeActionsResponse }
  | { available: false; reason: WarmDiagnosticsFailureReason };

export type WarmDiagnosticsFailureReason =
  | "timeout"
  | "ipc-error"
  | "schema-mismatch"
  | "stale-answer";

export type WarmDiagnosticsResult =
  | { available: true; response: WarmDiagnosticsResponse }
  | { available: false; reason: WarmDiagnosticsFailureReason };

const PositionSchema = obj({ line: num(), character: num() }, { open: true });
const RangeSchema = obj({ start: PositionSchema, end: PositionSchema }, { open: true });

const LspCodeActionSchema = obj(
  {
    title: str(),
    kind: opt(str()),
    diagnostics: opt(arr(LspWireDiagnosticSchema)),
    edit: opt(unknown()),
    command: opt(unknown()),
    data: opt(unknown()),
    isPreferred: opt(bool()),
    disabled: opt(obj({ reason: opt(str()) }, { open: true })),
  },
  { open: true },
);

const isWarmDiagnosticsResponse: RuntimeGuard<WarmDiagnosticsResponse> = compile(
  obj(
    {
      route: lit("diagnostics"),
      version: num(),
      diagnostics: arr(LspDiagnosticSchema),
      contentHash: str(),
      servedAt: num(),
      fresh: bool(),
      inconclusive: bool(),
      confirmation: opt(oneOf(["confirmed", "partial"])),
      unconfirmedServerIds: opt(arr(str())),
    },
    { open: true },
  ),
).check;

const isWarmCodeActionsResponse: RuntimeGuard<WarmCodeActionsResponse> = compile(
  obj(
    {
      route: lit("code-actions"),
      version: num(),
      contentHash: str(),
      servedAt: num(),
      actions: arr(arr(LspCodeActionSchema)),
    },
    { open: true },
  ),
).check;

const isWarmTurnEndResponse: RuntimeGuard<WarmTurnEndResponse> = compile(
  obj(
    {
      route: lit("turn-end"),
      version: num(),
      turnEnd: opt(str()),
      tests: opt(str()),
      deliveryId: opt(str()),
    },
    { open: true },
  ),
).check;

const isWarmTurnEndAckResponse: RuntimeGuard<WarmTurnEndAckResponse> = compile(
  obj({ route: lit("turn-end-ack"), version: num(), acknowledged: bool() }, { open: true }),
).check;

const WarmDiagnosticsRequestSchema = obj(
  {
    route: lit("diagnostics"),
    version: num(),
    file: str(),
    cwd: str(),
    content: str(),
    contentHash: str(),
    deadlineAt: num(),
  },
  { open: true },
);

const WarmCodeActionsRequestSchema = obj(
  {
    route: lit("code-actions"),
    version: num(),
    file: str(),
    cwd: str(),
    contentHash: str(),
    ranges: arr(RangeSchema),
    deadlineAt: num(),
  },
  { open: true },
);

export const isWarmLspRequest: RuntimeGuard<WarmDiagnosticsRequest | WarmCodeActionsRequest> =
  compile(union([WarmDiagnosticsRequestSchema, WarmCodeActionsRequestSchema])).check;

export function contentHash(content: string): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

type WarmIpcOutcome<TResponse> =
  | { available: true; response: TResponse }
  | { available: false; reason: WarmDiagnosticsFailureReason };

interface WarmIpcExchange<TResponse extends LspBoundaryValue> {
  buildRequest: (deadlineAt: number) => RuntimeValue;
  isResponse: RuntimeGuard<TResponse>;
  validate: (result: TResponse, deadlineAt: number) => WarmDiagnosticsFailureReason | undefined;
}

function settleWarmReply<TResponse extends LspBoundaryValue>(
  reply: LspBoundaryValue,
  exchange: WarmIpcExchange<TResponse>,
  deadlineAt: number,
): WarmIpcOutcome<TResponse> {
  if (!isObjectRecord(reply)) return { available: false, reason: "schema-mismatch" };
  const { result, error } = reply;
  if (error || !result) return { available: false, reason: "ipc-error" };
  if (!exchange.isResponse(result)) return { available: false, reason: "schema-mismatch" };
  const reason = exchange.validate(result, deadlineAt);
  if (reason !== undefined) return { available: false, reason };
  return { available: true, response: result };
}

type WarmIpcTransportFailure = "timeout" | "ipc-error" | "schema-mismatch";

interface WarmIpcLineExchange<TResult> {
  readonly request: (deadlineAt: number) => RuntimeValue;
  readonly decodeReply: (reply: LspBoundaryValue, deadlineAt: number) => TResult;
  readonly fail: (reason: WarmIpcTransportFailure) => TResult;
}

function exchangeWarmIpcLine<TResult>(
  endpoint: string,
  timeoutMs: number,
  exchange: WarmIpcLineExchange<TResult>,
): Promise<TResult> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: TResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const deadlineAt = Date.now() + timeoutMs;
    const socket = net.createConnection(endpoint);
    socket.setEncoding("utf8");
    const timer = setTimeout(() => {
      finish(exchange.fail("timeout"));
    }, timeoutMs);
    timer.unref();
    socket.on("connect", () => {
      socket.write(`${JSON.stringify(exchange.request(deadlineAt))}\n`);
    });
    socket.on(
      "data",
      createWarmIpcLineReader((line) => {
        try {
          const reply: LspBoundaryValue = JSON.parse(line);
          finish(exchange.decodeReply(reply, deadlineAt));
        } catch {
          finish(exchange.fail("schema-mismatch"));
        }
      }),
    );
    socket.on("error", () => {
      finish(exchange.fail("ipc-error"));
    });
    socket.on("close", () => {
      finish(exchange.fail("ipc-error"));
    });
  });
}

async function requestOverWarmIpc<TResponse extends LspBoundaryValue>(
  endpoint: string,
  timeoutMs: number,
  exchange: WarmIpcExchange<TResponse>,
): Promise<WarmIpcOutcome<TResponse>> {
  if (!(await isOwnSocket(endpoint))) return { available: false, reason: "ipc-error" };
  return exchangeWarmIpcLine<WarmIpcOutcome<TResponse>>(endpoint, timeoutMs, {
    request: exchange.buildRequest,
    decodeReply: (reply, deadlineAt) => settleWarmReply(reply, exchange, deadlineAt),
    fail: (reason) => ({ available: false, reason }),
  });
}

export function requestWarmDiagnostics(
  cwd: string,
  incumbentPid: number,
  file: string,
  content: string,
  timeoutMs: number,
): Promise<WarmDiagnosticsResult> {
  const expectedHash = contentHash(content);
  return requestOverWarmIpc(diagnosticsIpcPathForCwd(cwd, incumbentPid), timeoutMs, {
    buildRequest: (deadlineAt): WarmDiagnosticsRequest => ({
      route: "diagnostics",
      version: WARM_DIAGNOSTICS_SCHEMA_VERSION,
      file,
      cwd,
      content,
      contentHash: expectedHash,
      deadlineAt,
    }),
    isResponse: isWarmDiagnosticsResponse,
    validate: (result, deadlineAt) => {
      if (result.route !== "diagnostics" || result.version !== WARM_DIAGNOSTICS_SCHEMA_VERSION) {
        return "schema-mismatch";
      }
      if (
        !result.fresh ||
        result.inconclusive ||
        result.contentHash !== expectedHash ||
        result.servedAt > deadlineAt
      ) {
        return "stale-answer";
      }
      return undefined;
    },
  });
}

export function requestWarmCodeActions(
  cwd: string,
  incumbentPid: number,
  file: string,
  expectedContentHash: string,
  ranges: WarmCodeActionRange[],
  timeoutMs: number,
): Promise<WarmCodeActionsResult> {
  return requestOverWarmIpc(diagnosticsIpcPathForCwd(cwd, incumbentPid), timeoutMs, {
    buildRequest: (deadlineAt): WarmCodeActionsRequest => ({
      route: "code-actions",
      version: WARM_DIAGNOSTICS_SCHEMA_VERSION,
      file,
      cwd,
      contentHash: expectedContentHash,
      ranges,
      deadlineAt,
    }),
    isResponse: isWarmCodeActionsResponse,
    validate: (result, deadlineAt) => {
      if (
        result.route !== "code-actions" ||
        result.version !== WARM_DIAGNOSTICS_SCHEMA_VERSION ||
        !Array.isArray(result.actions) ||
        result.actions.length !== ranges.length ||
        result.actions.some((actions) => !Array.isArray(actions))
      ) {
        return "schema-mismatch";
      }
      if (result.contentHash !== expectedContentHash || result.servedAt > deadlineAt) {
        return "stale-answer";
      }
      return undefined;
    },
  });
}

export interface WarmAnalyzeRequest {
  file: string;
  cwd: string;
}

export const WARM_TURN_END_SCHEMA_VERSION = 2;

export interface WarmTurnEndRequest {
  route: "turn-end";
  version: number;
  cwd: string;
}

export interface WarmTurnEndResponse {
  route: "turn-end";
  version: number;
  turnEnd?: string;
  tests?: string;
  deliveryId?: string;
}

export interface WarmTurnEndAckRequest {
  route: "turn-end-ack";
  version: number;
  cwd: string;
  deliveryId: string;
}

export interface WarmTurnEndAckResponse {
  route: "turn-end-ack";
  version: number;
  acknowledged: boolean;
}

export type WarmTurnEndResult =
  | { available: true; response: WarmTurnEndResponse }
  | { available: false; reason: WarmDiagnosticsFailureReason };

export async function requestWarmTurnEnd(
  cwd: string,
  timeoutMs = 55_000,
): Promise<WarmTurnEndResult> {
  const startedAt = Date.now();
  const first = await requestOverWarmIpc(ipcPathForCwd(cwd), timeoutMs, {
    buildRequest: (): WarmTurnEndRequest => ({
      route: "turn-end",
      version: WARM_TURN_END_SCHEMA_VERSION,
      cwd,
    }),
    isResponse: isWarmTurnEndResponse,
    validate: (result) =>
      result.route === "turn-end" && result.version === WARM_TURN_END_SCHEMA_VERSION
        ? undefined
        : "schema-mismatch",
  });
  if (!first.available) return first;
  const { deliveryId } = first.response;
  if (!deliveryId) return first;

  const remainingMs = timeoutMs - (Date.now() - startedAt);
  if (remainingMs <= 0) return { available: false, reason: "timeout" };
  const ack = await requestOverWarmIpc(ipcPathForCwd(cwd), remainingMs, {
    buildRequest: (): WarmTurnEndAckRequest => ({
      route: "turn-end-ack",
      version: WARM_TURN_END_SCHEMA_VERSION,
      cwd,
      deliveryId,
    }),
    isResponse: isWarmTurnEndAckResponse,
    validate: (result) =>
      result.route === "turn-end-ack" && result.acknowledged ? undefined : "ipc-error",
  });
  return ack.available
    ? { available: true, response: first.response }
    : { available: false, reason: ack.reason };
}

function warmAnalyzeResult(reply: LspBoundaryValue): McpAnalyzeResult | undefined {
  if (!isObjectRecord(reply) || reply.error) return undefined;
  const { result } = reply;
  return isMcpAnalyzeResult(result) ? result : undefined;
}

export interface TurnEndStatus {
  ran: number;
  skipped: number;
  lastSkipReason?: string;
  lastRunAt?: string;
  lastSkipAt?: string;
}

export function turnEndStatusPathForCwd(cwd: string): string {
  return path.join(os.tmpdir(), `choco-pi-lsp-turn-end-${workspaceHash(cwd)}.json`);
}

export async function readTurnEndStatus(cwd: string): Promise<TurnEndStatus | undefined> {
  try {
    const raw = await fs.promises.readFile(turnEndStatusPathForCwd(cwd), "utf8");
    const parsed: LspBoundaryValue = JSON.parse(raw);
    if (!isObjectRecord(parsed)) return undefined;
    const { ran, skipped, lastSkipReason, lastRunAt, lastSkipAt } = parsed;
    return {
      ran: isRuntimeNumber(ran) ? ran : 0,
      skipped: isRuntimeNumber(skipped) ? skipped : 0,
      lastSkipReason: isRuntimeString(lastSkipReason) ? lastSkipReason : undefined,
      lastRunAt: isRuntimeString(lastRunAt) ? lastRunAt : undefined,
      lastSkipAt: isRuntimeString(lastSkipAt) ? lastSkipAt : undefined,
    };
  } catch {
    return undefined;
  }
}

const turnEndStatusWrites = new Map<string, Promise<void>>();

async function writeTurnEndOutcome(
  cwd: string,
  outcome: { ran: true } | { ran: false; reason: string },
): Promise<void> {
  try {
    const now = new Date().toISOString();
    const previous = (await readTurnEndStatus(cwd)) ?? { ran: 0, skipped: 0 };
    const next: TurnEndStatus = outcome.ran
      ? { ...previous, ran: previous.ran + 1, lastRunAt: now }
      : {
          ...previous,
          skipped: previous.skipped + 1,
          lastSkipReason: outcome.reason,
          lastSkipAt: now,
        };
    await writeFileAtomicAsync(turnEndStatusPathForCwd(cwd), `${JSON.stringify(next)}\n`);
  } catch {}
}

export function recordTurnEndOutcome(
  cwd: string,
  outcome: { ran: true } | { ran: false; reason: string },
): Promise<void> {
  const statusPath = turnEndStatusPathForCwd(cwd);
  const previousWrite = turnEndStatusWrites.get(statusPath) ?? Promise.resolve();
  const write = previousWrite.then(() => writeTurnEndOutcome(cwd, outcome));
  turnEndStatusWrites.set(statusPath, write);
  void write.then(() => {
    if (turnEndStatusWrites.get(statusPath) === write) turnEndStatusWrites.delete(statusPath);
  });
  return write;
}

export function requestWarmAnalyze(
  cwd: string,
  file: string,
  timeoutMs = 30_000,
): Promise<McpAnalyzeResult | undefined> {
  return exchangeWarmIpcLine<McpAnalyzeResult | undefined>(ipcPathForCwd(cwd), timeoutMs, {
    request: (): WarmAnalyzeRequest => ({ file, cwd }),
    decodeReply: warmAnalyzeResult,
    fail: () => undefined,
  });
}

export function createWarmIpcLineReader(onLine: (line: string) => void): (chunk: string) => void {
  let buffer = "";
  let dispatched = false;
  return (chunk: string) => {
    if (dispatched) return;
    buffer += chunk;
    const newline = buffer.indexOf("\n");
    if (newline === -1) return;
    dispatched = true;
    onLine(buffer.slice(0, newline));
  };
}

export function createWarmIpcRequestQueue() {
  let chain: Promise<unknown> = Promise.resolve();
  return {
    enqueue<T>(work: () => Promise<T>): Promise<T> {
      const next = chain.then(work);
      chain = next.catch(() => undefined);
      return next;
    },
  };
}
