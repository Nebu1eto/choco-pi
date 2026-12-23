#!/usr/bin/env node
import { createInterface } from "node:readline";
import { parseJsonLine } from "../../src/boundary.ts";
import { stringField } from "../../src/pi-rpc/protocol.ts";

createInterface({ input: process.stdin }).on("line", (raw) => {
  const request = parseJsonLine(raw);
  const reply = {
    type: "response",
    id: stringField(request, "id"),
    command: stringField(request, "type"),
  };
  const refused =
    stringField(request, "message") === "refused" ||
    stringField(request, "streamingBehavior") !== "followUp";
  const response = refused
    ? { ...reply, success: false, error: "no room" }
    : { ...reply, success: true, data: { disposition: "queued" } };
  const settled = { type: "agent_settled", aborted: true };
  process.stdout.write([response, settled].map((frame) => JSON.stringify(frame) + "\n").join(""));
});
