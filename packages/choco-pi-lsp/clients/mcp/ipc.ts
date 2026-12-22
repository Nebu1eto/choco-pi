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
import { isObjectRecord, type LspBoundaryValue } from "../runtime-guards.ts";
import { LspDiagnosticSchema, LspWireDiagnosticSchema } from "../lsp/client/schemas.ts";
import * as crypto from "node:crypto";
import * as net from "node:net";
import type { LSPCodeAction, LSPDiagnostic } from "../lsp/client.ts";
import { diagnosticsIpcPathForCwd, isOwnSocket } from "./warm-socket-path.ts";

export const WARM_DIAGNOSTICS_SCHEMA_VERSION = 1;
export const WARM_CODE_ACTION_LOOKUP_LIMIT = 6;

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
