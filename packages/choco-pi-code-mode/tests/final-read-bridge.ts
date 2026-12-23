#!/usr/bin/env node
import { access, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { compile, int, obj, opt, str } from "@earendil-works/pi-schema";
import type { BoundaryRecord } from "../src/tools/boundary.ts";

const directory = dirname(process.argv[1] ?? "");
const bridgeRequest = compile(
  obj({ request_id: int(), op: str(), after_seq: opt(int()), wait_ms: opt(int()) }, { open: true }),
);
let printed = false;
let held = false;

function reply(requestId: number, result: BoundaryRecord): void {
  process.stdout.write(
    `${JSON.stringify({ request_id: requestId, ok: true, result, error: null })}\n`,
  );
}

async function released(): Promise<void> {
  await writeFile(join(directory, "held"), "");
  while (
    await access(join(directory, "release")).then(
      () => false,
      () => true,
    )
  )
    await delay(5);
}

async function read(requestId: number, afterSeq: number, waitMs: number): Promise<void> {
  if (waitMs === 0 && printed && !held) {
    held = true;
    await released();
  } else await delay(waitMs);
  const chunk = { seq: 1, stream: "stdout", chunk: Buffer.from("IMPORTANT").toString("base64") };
  reply(requestId, {
    chunks: printed && afterSeq < 1 ? [chunk] : [],
    nextSeq: printed ? 2 : 1,
    exited: false,
    exitCode: null,
    closed: false,
    failure: null,
  });
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const request: unknown = JSON.parse(line);
  if (!bridgeRequest.check(request)) throw new Error("unexpected bridge request");
  if (request.op === "read") {
    void read(request.request_id, request.after_seq ?? 0, request.wait_ms ?? 0);
    return;
  }
  reply(request.request_id, {});
  if (request.op === "write") printed = true;
  if (request.op === "shutdown") process.exit(0);
});
