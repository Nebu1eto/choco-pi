#!/usr/bin/env node
import { basename } from "node:path";
import { compile, int, obj, opt, str } from "@earendil-works/pi-schema";
import type { BoundaryRecord } from "../src/tools/boundary.ts";
import { STORE_BRIDGE_TOOL_NAME } from "../src/tools/code-mode/session-store.ts";

const scenario = basename(process.argv[1] ?? "");
const clientMessage = compile(
  obj(
    { type: str(), id: opt(int()), request: opt(obj({ method: str() }, { open: true })) },
    { open: true },
  ),
);

let buffer = Buffer.alloc(0);
let executeId = 0;
let terminateId = 0;
const waitIds: number[] = [];
let finished = false;

function frame(message: BoundaryRecord): Buffer {
  const payload = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length);
  return Buffer.concat([header, payload]);
}

function send(...messages: BoundaryRecord[]): void {
  process.stdout.write(Buffer.concat(messages.map(frame)));
}

function response(id: number, value: BoundaryRecord): BoundaryRecord {
  return { type: "operation/response", id, result: { status: "ok", value } };
}

function answer(id: number, value: BoundaryRecord): void {
  send(response(id, value));
}

function live(id: number, kind: "Result" | "Terminated" | "Yielded", text: string): BoundaryRecord {
  const body = { cell_id: "1", content_items: [{ type: "input_text", text }] };
  return response(id, { outcome: { LiveCell: { [kind]: body } } });
}

function missing(id: number): BoundaryRecord {
  const body = { cell_id: "1", content_items: [], error_text: "exec cell 1 not found" };
  return response(id, { outcome: { MissingCell: { Result: body } } });
}

function note(text: string): BoundaryRecord {
  return {
    type: "delegate/request",
    id: 2,
    request: { type: "notification/send", cellId: "1", text },
  };
}

function startCell(id: number): void {
  executeId = id;
  answer(id, { type: "execution/started", cellId: "1" });
  const invocation = {
    cell_id: "1",
    runtime_tool_call_id: "store-1",
    input: { key: "k", value: 1 },
    tool_name: { name: STORE_BRIDGE_TOOL_NAME },
  };
  send({ type: "delegate/request", id: 1, request: { type: "tool/invoke", invocation } });
}

function yieldInitially(): void {
  const value = { Yielded: { cell_id: "1", content_items: [] } };
  send({ type: "execute/initialResponse", id: executeId, result: { status: "ok", value } });
}

function cancelWait(id: number): void {
  if (scenario === "yield") send(live(id, "Yielded", "partial"));
  if (scenario === "result") {
    finished = true;
    send(live(id, "Result", "RESULT"));
  }
  if (scenario === "duplicate-ending") {
    finished = true;
    send(live(terminateId, "Terminated", "rest"), live(id, "Terminated", "rest"));
  }
  if (scenario === "result-between-missing")
    send(
      note("noted"),
      missing(terminateId),
      live(id, "Result", "RESULT"),
      ...waitIds.filter((waitId) => waitId !== id).map(missing),
    );
}

function wait(id: number): void {
  waitIds.push(id);
  if (finished) send(missing(id));
}

function terminate(id: number): void {
  terminateId = id;
  const results = waitIds.map((waitId) => live(waitId, "Result", "RESULT"));
  if (finished) send(missing(id));
  else if (scenario === "missing-first") send(missing(id), ...results);
  else if (scenario === "missing-last") send(...results, missing(id));
  else if (scenario === "yield") {
    finished = true;
    send(live(id, "Terminated", "rest"));
  }
}

function handleRequest(id: number, method: string): void {
  if (method === "session/open" || method === "session/shutdown") answer(id, {});
  if (method === "session/execute") startCell(id);
  if (method === "session/wait") wait(id);
  if (method === "session/terminate") terminate(id);
}

function handlePayload(payload: Buffer): void {
  const message: unknown = JSON.parse(payload.toString("utf8"));
  if (!clientMessage.check(message)) throw new Error("unexpected client message");
  const { type, id = 0, request } = message;
  if (type === "connection/hello")
    send({ type: "connection/ready", selectedVersion: 1, capabilities: [] });
  if (type === "delegate/response" && id === 1) yieldInitially();
  if (type === "operation/cancel") cancelWait(id);
  if (request) handleRequest(id, request.method);
}

process.stdin.on("data", (chunk: Buffer) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (buffer.length >= 4 && buffer.length >= buffer.readUInt32LE(0) + 4) {
    const end = buffer.readUInt32LE(0) + 4;
    const payload = buffer.subarray(4, end);
    buffer = buffer.subarray(end);
    handlePayload(payload);
  }
});
process.stdin.on("end", () => process.exit(0));
